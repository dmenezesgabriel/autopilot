import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  captureSessionGuards,
  defaultSessionGuardPorts,
  parseSessionGuards,
  recoverSessionGuards,
  snapshotPathFor,
  teardownSessionGuards,
  type SessionGuard,
} from "./session-guards.ts";
import { parseEnvMap } from "./workflow.ts";
import type { LoopEvent } from "./event-registry.ts";

describe("parseSessionGuards", () => {
  it("parses capture, restore, and verify guards and rejects a capture-only guard", () => {
    const guards = parseSessionGuards(
      {
        guards: [
          { name: "playwright", restore: "rm -rf .playwright-cli", timeout_seconds: 10 },
          { name: "state", capture: ["echo", "abc"], verify: ["test", "-n", "1"] },
        ],
      },
      "w.session",
      parseEnvMap,
    );

    assert.equal(guards.length, 2);
    assert.equal(guards[0]?.timeoutMs, 10_000);
    assert.deepEqual(guards[1]?.capture, ["echo", "abc"]);
    assert.throws(
      () => parseSessionGuards({ guards: [{ name: "only-capture", capture: "echo x" }] }, "w.session", parseEnvMap),
      /at least one of restore or verify/,
    );
  });
});

describe("session guards lifecycle and crash recovery", () => {
  let dir = "";
  let runDir = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "session-guards-"));
    runDir = join(dir, ".autopilot-run");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("captures baseline, restores drifted state with AUTOPILOT_GUARD_BASELINE, verifies clean, and deletes the snapshot", async () => {
    const target = join(dir, "device.txt");
    await writeFile(target, "rotation=0\n");
    const events: LoopEvent[] = [];
    const ports = { ...defaultSessionGuardPorts, emit: async (event: LoopEvent) => void events.push(event) };
    const guards: SessionGuard[] = [
      {
        name: "device-rotation",
        capture: `cat "${target}"`,
        restore: `printf '%s\\n' "$AUTOPILOT_GUARD_BASELINE" > "${target}"`,
        verify: `test "$(cat "${target}")" = "$AUTOPILOT_GUARD_BASELINE" || { echo "still drifted"; exit 1; }`,
        timeoutMs: 5_000,
      },
    ];

    const baselines = await captureSessionGuards(guards, { repoRoot: dir, runDir }, ports);
    assert.equal(baselines["device-rotation"], "rotation=0");
    // Simulate session mutating external state
    await writeFile(target, "rotation=3\n");

    await teardownSessionGuards(guards, { repoRoot: dir, runDir }, baselines, ports);

    assert.equal((await readFile(target, "utf8")).trim(), "rotation=0");
    assert.deepEqual(events, [{ type: "session_guard_restored", guard: "device-rotation", phase: "session_end" }]);
    await assert.rejects(() => access(snapshotPathFor(runDir)));
  });

  it("emits session_guard_drifted when verify exits 1, and recovers persisted snapshots after a simulated SIGKILL", async () => {
    const target = join(dir, "store.txt");
    await writeFile(target, "original\n");
    const events: LoopEvent[] = [];
    const ports = { ...defaultSessionGuardPorts, emit: async (event: LoopEvent) => void events.push(event) };
    const guards: SessionGuard[] = [
      {
        name: "immutable-store",
        capture: `cat "${target}"`,
        restore: null,
        verify: `test "$(cat "${target}")" = "$AUTOPILOT_GUARD_BASELINE" || { echo "store changed"; exit 1; }`,
        timeoutMs: 5_000,
      },
    ];

    await captureSessionGuards(guards, { repoRoot: dir, runDir }, ports);
    await writeFile(target, "mutated-before-sigkill\n");

    // Loop died before teardown; startup calls recoverSessionGuards
    const recovered = await recoverSessionGuards(guards, { repoRoot: dir, runDir }, ports);

    assert.equal(recovered, true);
    assert.deepEqual(events, [
      { type: "session_guard_drifted", guard: "immutable-store", phase: "startup_recovery", findings: "store changed" },
    ]);
    assert.equal(await recoverSessionGuards(guards, { repoRoot: dir, runDir }, ports), false);
  });
});
