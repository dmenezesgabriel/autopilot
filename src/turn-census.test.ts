import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import type { MarkedProcess } from "./session-reaper.ts";
import { ProcfsSessionProcesses, SESSION_MARK } from "./session-reaper.ts";
import { MarkedTurnCensus, startedDescendants, type MarkedProcessSource } from "./turn-census.ts";

/** A process table the test changes between the start and the end of a turn. */
class FakeMarkedProcesses implements MarkedProcessSource {
  constructor(public live: Array<MarkedProcess & { mark: string }>) {}

  async marked(prefix: string): Promise<MarkedProcess[]> {
    return this.live.filter((entry) => entry.mark.startsWith(prefix)).map(({ pid, ppid, argv }) => ({ pid, ppid, argv }));
  }
}

describe("MarkedTurnCensus", () => {
  it("tells a process the turn started from one that was already running, and a descendant from a reparented daemon", async () => {
    const table = new FakeMarkedProcesses([{ pid: 10, ppid: 1, argv: ["opencode", "acp"], mark: "run#a" }]);
    const census = new MarkedTurnCensus(table, "run#a", 10);
    await census.begin();
    table.live.push(
      { pid: 11, ppid: 10, argv: ["zsh", "-c", "queue make check"], mark: "run#a" },
      { pid: 12, ppid: 11, argv: ["queue", "make", "check"], mark: "run#a" },
      { pid: 13, ppid: 1, argv: ["adb", "fork-server"], mark: "run#a" },
    );

    assert.deepEqual(await census.end(), [
      { pid: 10, ppid: 1, command: "opencode acp", startedThisTurn: false, startedThisSession: false, descendant: false },
      { pid: 11, ppid: 10, command: "zsh -c queue make check", startedThisTurn: true, startedThisSession: true, descendant: true },
      { pid: 12, ppid: 11, command: "queue make check", startedThisTurn: true, startedThisSession: true, descendant: true },
      { pid: 13, ppid: 1, command: "adb fork-server", startedThisTurn: true, startedThisSession: true, descendant: false },
    ]);
  });

  // one repository's replies r91 and r92 (2026-12-10): a build started in one turn was still running when the next turn ended,
  // and counted as already running, so the loop woke the orchestrator instead of waiting for it.
  it("counts a job an earlier turn of the session started as the session's own, and a helper running before the first turn as not", async () => {
    const table = new FakeMarkedProcesses([
      { pid: 10, ppid: 1, argv: ["opencode", "acp"], mark: "run#a" },
      { pid: 11, ppid: 10, argv: ["opencode", "serve"], mark: "run#a" },
    ]);
    const census = new MarkedTurnCensus(table, "run#a", 10);
    await census.begin();
    table.live.push({ pid: 12, ppid: 10, argv: ["jobq", "gradlew", "assembleDebug"], mark: "run#a" });
    await census.end();
    await census.begin();

    const second = await census.end();

    assert.deepEqual(
      second.map(({ pid, startedThisTurn, startedThisSession }) => ({ pid, startedThisTurn, startedThisSession })),
      [
        { pid: 10, startedThisTurn: false, startedThisSession: false },
        { pid: 11, startedThisTurn: false, startedThisSession: false },
        { pid: 12, startedThisTurn: false, startedThisSession: true },
      ],
    );
  });

  it("leaves out another session's processes and those that ended during the turn", async () => {
    const table = new FakeMarkedProcesses([
      { pid: 10, ppid: 1, argv: ["opencode", "acp"], mark: "run#a" },
      { pid: 20, ppid: 1, argv: ["sleep", "9"], mark: "run#b" },
    ]);
    const census = new MarkedTurnCensus(table, "run#a", 10);
    await census.begin();
    table.live = table.live.filter((entry) => entry.pid !== 10);

    assert.deepEqual(await census.end(), []);
  });

  it("distinguishes a live descendant child from a reparented daemon in real /proc", { skip: process.platform !== "linux" }, async () => {
    const mark = `turn-census-test#${process.pid}`;
    const table = new ProcfsSessionProcesses();
    const census = new MarkedTurnCensus(table, mark, process.pid);
    await census.begin();
    const child = spawn("sleep", ["30"], { env: { ...process.env, [SESSION_MARK]: mark }, stdio: "ignore" });
    const launcher = spawn("sh", ["-c", "setsid sleep 31 >/dev/null 2>&1 & echo $!"], {
      env: { ...process.env, [SESSION_MARK]: mark },
    });
    const daemonPid = await new Promise<number>((resolve) =>
      launcher.stdout.once("data", (chunk: Buffer) => resolve(Number(String(chunk).trim()))),
    );
    await new Promise<void>((resolve) => launcher.once("exit", () => resolve()));
    try {
      const found = await census.end();
      const byCommand = new Map(found.map((entry) => [entry.command, entry]));
      assert.equal(byCommand.get("sleep 30")?.startedThisTurn, true);
      assert.equal(byCommand.get("sleep 30")?.descendant, true);
      assert.equal(byCommand.get("sleep 31")?.startedThisTurn, true);
      assert.equal(byCommand.get("sleep 31")?.descendant, false);
    } finally {
      child.kill("SIGKILL");
      table.signal(daemonPid, "SIGKILL");
    }
  });
});

describe("startedDescendants", () => {
  it("keeps only processes started this turn under the agent tree, excluding ignored helpers", () => {
    const procs = [
      { pid: 10, ppid: 1, command: "opencode acp", startedThisTurn: false, startedThisSession: false, descendant: false },
      { pid: 11, ppid: 10, command: "/cache/opencode-pty daemon --runtime-dir /tmp", startedThisTurn: true, startedThisSession: true, descendant: true },
      { pid: 12, ppid: 11, command: "timeout 2700 bash gate.sh", startedThisTurn: true, startedThisSession: true, descendant: true },
      { pid: 13, ppid: 1, command: "adb -L tcp:5037 fork-server", startedThisTurn: true, startedThisSession: true, descendant: false },
      { pid: 14, ppid: 10, command: "old-helper", startedThisTurn: false, startedThisSession: false, descendant: true },
    ];

    const kept = startedDescendants(procs, /\bopencode-pty\b.*\bdaemon\b/);

    assert.deepEqual(kept.map((p) => p.pid), [12]);
  });

  it("keeps a job an earlier turn of the session started that is still running", () => {
    const build = { pid: 174253, ppid: 174248, command: "bash jobq scripts/gradlew-jbr :app:assembleDebug", startedThisTurn: false, startedThisSession: true, descendant: true };

    assert.deepEqual(startedDescendants([build]), [build]);
  });
});
