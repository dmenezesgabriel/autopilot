import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateFinishChecks,
  formatFinishFailurePrompt,
  parseFinishConfig,
  runFinishCheckCommand,
  type FinishCheck,
  type FinishCheckPorts,
} from "./finish-checks.ts";
import { parseEnvMap } from "./workflow.ts";
import type { LoopEvent } from "./event-registry.ts";

const INPUT = {
  repoRoot: "/repo",
  runDir: "/repo/.autopilot-run",
  startHead: "aaa111",
  head: "bbb222",
  row: "SL-42",
};

describe("parseFinishConfig", () => {
  it("parses max_retries, checks, when_changed, and array placeholders", () => {
    const config = parseFinishConfig(
      {
        max_retries: 3,
        checks: [
          {
            name: "doc-drift",
            command: ["python3", "drift.py", "--rev", "{{head}}"],
            timeout_seconds: 15,
            when_changed: ["^docs/"],
            env: { FOO: "bar" },
          },
        ],
      },
      "autopilot.yaml.finish",
      parseEnvMap,
    );

    assert.equal(config.maxRetries, 3);
    assert.equal(config.checks.length, 1);
    assert.equal(config.checks[0]?.name, "doc-drift");
    assert.equal(config.checks[0]?.timeoutMs, 15_000);
    assert.equal(config.checks[0]?.whenChanged[0]?.test("docs/backlog.md"), true);
    assert.deepEqual(config.checks[0]?.env, { FOO: "bar" });
  });

  it("refuses unknown placeholders, shell-string placeholders, and bad max_retries", () => {
    assert.throws(
      () => parseFinishConfig({ checks: [{ command: ["echo", "{{bogus}}"] }] }, "w.finish", parseEnvMap),
      /bogus/,
    );
    assert.throws(
      () => parseFinishConfig({ checks: [{ command: "echo {{head}}" }] }, "w.finish", parseEnvMap),
      /no \{\{field\}\} placeholders in a shell string/,
    );
    assert.throws(
      () => parseFinishConfig({ max_retries: 0 }, "w.finish", parseEnvMap),
      /integer 1 or above/,
    );
  });
});

describe("evaluateFinishChecks", () => {
  it("renders placeholders, passes AUTOPILOT_* env, skips non-matching when_changed, and collects all exit-1 failures", async () => {
    const ran: Array<{ command: string | string[]; env: Record<string, string> | undefined }> = [];
    const emitted: LoopEvent[] = [];
    const checks: FinishCheck[] = [
      { name: "skip-me", command: ["echo", "{{head}}"], timeoutMs: 5_000, whenChanged: [/^android\//] },
      { name: "doc-drift", command: ["drift", "--rev", "{{head}}", "--from", "{{start_head}}"], timeoutMs: 5_000, whenChanged: [/^docs\//] },
      { name: "broken", command: ["bad-tool"], timeoutMs: 5_000, whenChanged: [] },
      { name: "receipt", command: ["check-receipt"], timeoutMs: 5_000, whenChanged: [] },
    ];
    const ports: FinishCheckPorts = {
      changedFiles: async () => ["docs/backlog.md"],
      runCheck: async (command, _event, _timeoutMs, context) => {
        ran.push({ command, env: context.env });
        if (Array.isArray(command) && command[0] === "drift") return "error: broken ADR link";
        if (Array.isArray(command) && command[0] === "bad-tool") throw new Error("exit 2");
        return "receipt stale";
      },
      emit: async (event) => {
        emitted.push(event);
      },
    };

    const failures = await evaluateFinishChecks(checks, INPUT, ports);

    assert.deepEqual(failures, [
      { name: "doc-drift", findings: "error: broken ADR link" },
      { name: "receipt", findings: "receipt stale" },
    ]);
    assert.equal(ran.length, 3);
    assert.deepEqual(ran[0]?.command, ["drift", "--rev", "bbb222", "--from", "aaa111"]);
    assert.equal(ran[0]?.env?.["AUTOPILOT_START_HEAD"], "aaa111");
    assert.equal(ran[0]?.env?.["AUTOPILOT_HEAD"], "bbb222");
    assert.equal(ran[0]?.env?.["AUTOPILOT_ROW"], "SL-42");
    assert.equal(ran[0]?.env?.["AUTOPILOT_JOURNAL"], "/repo/.autopilot-run/events.jsonl");
    assert.deepEqual(emitted, [{ type: "finish_check_error", check: "broken", error: "exit 2" }]);
    assert.match(formatFinishFailurePrompt(failures), /\[doc-drift\]\nerror: broken ADR link/);
    assert.match(formatFinishFailurePrompt(failures), /\[receipt\]\nreceipt stale/);
  });

  it("runs a real command check through checkCommandDetailed (exit 0 passes, exit 1 reports findings)", async () => {
    const pass = await runFinishCheckCommand("exit 0", { type: "finish_check_failed" }, 5_000, {
      repoRoot: process.cwd(),
      runDir: process.cwd(),
    });
    const failFindings = await runFinishCheckCommand("echo 'missing marker'; exit 1", { type: "finish_check_failed" }, 5_000, {
      repoRoot: process.cwd(),
      runDir: process.cwd(),
    });

    assert.equal(pass, null);
    assert.equal(failFindings, "missing marker");
  });
});
