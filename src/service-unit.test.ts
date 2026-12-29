import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderUnit, unitNameFor, type UnitInput } from "./service-unit.ts";

const INPUT: UnitInput = {
  repoRoot: "/home/u/repos/app",
  command: ["/home/u/.nvm/versions/node/v24/bin/node", "/home/u/repos/autopilot/dist/cli.js"],
  home: "/home/u",
  runArguments: ["--agent", "devin"],
  callerPath: "",
};

describe("renderUnit", () => {
  it("runs this autopilot's `run` against the repository, with the node that holds the agents on PATH", () => {
    const unit = renderUnit(INPUT);

    assert.match(
      unit,
      /^ExecStart=\/home\/u\/\.nvm\/versions\/node\/v24\/bin\/node \/home\/u\/repos\/autopilot\/dist\/cli\.js run --repo \/home\/u\/repos\/app --agent devin$/m,
    );
    assert.match(unit, /^Environment=PATH=\/home\/u\/\.nvm\/versions\/node\/v24\/bin:\/home\/u\/\.local\/bin:\/home\/u\/\.opencode\/bin:/m);
  });

  it("carries the installing shell's PATH after its own entries, so the repository's own tools resolve", () => {
    // one repository, 2026-12-11: pnpm lives in ~/.local/share/pnpm, which the fixed list lacked, so every pnpm gate
    // in a unit from \`service install\` would fail; the loops ran under systemd-run with the caller's PATH.
    const unit = renderUnit({ ...INPUT, callerPath: "/home/u/.local/share/pnpm:/usr/bin:relative/bin::/home/u/.local/bin:/opt/sdk/platform-tools" });

    const path = /^Environment=PATH=(.*)$/m.exec(unit)?.[1] ?? "";
    assert.deepEqual(path.split(":"), [
      "/home/u/.nvm/versions/node/v24/bin",
      "/home/u/.local/bin",
      "/home/u/.opencode/bin",
      "/home/u/.local/share/pnpm",
      "/opt/sdk/platform-tools",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ]);
  });

  it("restarts a crash or a kill but never the loop's own circuit-breaker halt", () => {
    const unit = renderUnit(INPUT);

    assert.match(unit, /^Restart=on-failure$/m);
    assert.match(unit, /^RestartPreventExitStatus=1$/m);
  });

  it("signals only the loop on a stop, so it can end the agent's turn before the agent's own processes die", () => {
    assert.match(renderUnit(INPUT), /^KillMode=mixed$/m);
  });

  it("limits restarts, so a loop that cannot start does not retry forever", () => {
    const unit = renderUnit(INPUT);

    assert.match(unit, /^StartLimitIntervalSec=3600$/m);
    assert.match(unit, /^StartLimitBurst=5$/m);
  });

  it("starts with the user's session", () => {
    assert.match(renderUnit(INPUT), /^WantedBy=default\.target$/m);
  });

  it("quotes an argument that holds a space", () => {
    const unit = renderUnit({ ...INPUT, runArguments: ["--plan-follow-up", "/engineering-mode tackle this plan:"] });

    assert.match(unit, /--plan-follow-up "\/engineering-mode tackle this plan:"$/m);
  });

  it("quotes Environment=PATH when callerPath contains spaces and escapes % specifiers across fields", () => {
    const unit = renderUnit({
      ...INPUT,
      repoRoot: "/home/u/my repo 100%",
      callerPath: "/opt/my tools/bin:/opt/100%work/bin",
      runArguments: ["--plan-follow-up", "keep 100% pass"],
    });

    assert.match(unit, /^Description=autopilot loop for my repo 100%%$/m);
    assert.match(unit, /^WorkingDirectory=\/home\/u\/my repo 100%%$/m);
    assert.match(unit, /^Environment="PATH=[^"]*\/opt\/my tools\/bin:\/opt\/100%%work\/bin[^"]*"$/m);
    assert.match(unit, /--repo "\/home\/u\/my repo 100%%"/m);
    assert.match(unit, /--plan-follow-up "keep 100%% pass"$/m);
  });
});

describe("unitNameFor", () => {
  it("names the unit after the repository's directory", () => {
    assert.equal(unitNameFor("/home/u/repos/app"), "autopilot-app.service");
  });
});
