import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import type { LoopEvent } from "./event-registry.ts";
import {
  KEEP_ALIVE_ENV,
  newSessionMark,
  ProcfsSessionProcesses,
  REAP_TIMING,
  reapSession,
  runDirMarks,
  SESSION_MARK,
  type MarkedProcess,
  type SessionProcesses,
} from "./session-reaper.ts";
import { FakeClock } from "./testing/fake-mailbox.ts";

/** A process table whose processes end when the test says, or when signaled with what they honour. */
class FakeSessionProcesses implements SessionProcesses {
  readonly signals: Array<[number, string]> = [];

  constructor(
    private live: Array<MarkedProcess & { mark: string; ignoresTerm?: boolean }>,
  ) {}

  async marked(prefix: string): Promise<MarkedProcess[]> {
    return this.live
      .filter((process) => process.mark.startsWith(prefix))
      .map(({ pid, argv, keepAlive }) => ({ pid, argv, ...(keepAlive === undefined ? {} : { keepAlive }) }));
  }

  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
    this.signals.push([pid, signal]);
    this.live = this.live.filter((process) => process.pid !== pid || (signal === "SIGTERM" && process.ignoresTerm === true));
  }

  end(pid: number): void {
    this.live = this.live.filter((process) => process.pid !== pid);
  }
}

function depsOf(processes: SessionProcesses, clock: FakeClock, events: LoopEvent[]) {
  return { processes, clock, timing: REAP_TIMING, emit: async (event: LoopEvent) => void events.push(event) };
}

describe("reapSession", () => {
  it("does nothing and says nothing when the session left nothing", async () => {
    const processes = new FakeSessionProcesses([]);
    const events: LoopEvent[] = [];

    await reapSession("/r#a", depsOf(processes, new FakeClock(), events));

    assert.deepEqual(processes.signals, []);
    assert.deepEqual(events, []);
  });

  it("lets a process that ends within the grace end on its own, like a session-end hook", async () => {
    const processes = new FakeSessionProcesses([{ pid: 7, argv: ["bash", "close-browsers.sh"], mark: "/r#a" }]);
    const clock = new FakeClock((now) => {
      if (now >= 10_000) processes.end(7);
    });
    const events: LoopEvent[] = [];

    await reapSession("/r#a", depsOf(processes, clock, events));

    assert.deepEqual(processes.signals, []);
    assert.deepEqual(events, []);
  });

  it("stops what outlives the grace, SIGKILLs what outlives SIGTERM, and journals both", async () => {
    const processes = new FakeSessionProcesses([
      { pid: 7, argv: ["emulator", "-avd", "d"], mark: "/r#a" },
      { pid: 8, argv: ["stubborn-daemon"], mark: "/r#a", ignoresTerm: true },
      { pid: 9, argv: ["another-session"], mark: "/r#b" },
    ]);
    const clock = new FakeClock();
    const events: LoopEvent[] = [];

    await reapSession("/r#a", depsOf(processes, clock, events));

    assert.deepEqual(processes.signals, [[7, "SIGTERM"], [8, "SIGTERM"], [8, "SIGKILL"]]);
    assert.ok(clock.now() >= REAP_TIMING.graceMs, "the grace ran before any signal");
    assert.deepEqual(events, [{ type: "session_leftovers_stopped", processes: ["7 emulator -avd d", "8 stubborn-daemon"], killed: [8] }]);
  });

  it("finds every session of a run directory by the marks' shared start", async () => {
    const mark = newSessionMark("/repo/.run");
    const processes = new FakeSessionProcesses([
      { pid: 7, argv: ["recorder.mjs"], mark },
      { pid: 9, argv: ["elsewhere"], mark: newSessionMark("/other/.run") },
    ]);
    const events: LoopEvent[] = [];

    await reapSession(runDirMarks("/repo/.run"), { ...depsOf(processes, new FakeClock(), events), timing: { ...REAP_TIMING, graceMs: 0 } });

    assert.deepEqual(processes.signals, [[7, "SIGTERM"]]);
  });

  it("spares processes matching ignore rules or carrying AUTOPILOT_KEEP_ALIVE while still reaping real leaks", async () => {
    const processes = new FakeSessionProcesses([
      { pid: 10, argv: ["adb", "-L", "tcp:5037", "fork-server", "server"], mark: "/r#a" },
      { pid: 11, argv: ["shared-daemon", "--port", "9000"], mark: "/r#a", keepAlive: true },
      { pid: 12, argv: ["node", "boot-server.mjs"], mark: "/r#a" },
    ]);
    const events: LoopEvent[] = [];

    await reapSession("/r#a", {
      ...depsOf(processes, new FakeClock(), events),
      timing: { ...REAP_TIMING, graceMs: 0 },
      ignore: [{ match: /\badb\b/, alsoMatch: /fork-server/ }],
    });

    assert.deepEqual(processes.signals, [[12, "SIGTERM"]]);
    assert.deepEqual(events, [{ type: "session_leftovers_stopped", processes: ["12 node boot-server.mjs"], killed: [] }]);
  });
});

describe("ProcfsSessionProcesses", () => {
  it("marks keepAlive on a real process whose environment sets AUTOPILOT_KEEP_ALIVE=1", { skip: process.platform !== "linux" }, async () => {
    const mark = newSessionMark("/test-keep/.run");
    const child = spawn("sleep", ["60"], {
      env: { ...process.env, [SESSION_MARK]: mark, [KEEP_ALIVE_ENV]: "1" },
    });
    const table = new ProcfsSessionProcesses();
    try {
      const found = await table.marked(mark);
      assert.equal(found.length, 1);
      assert.equal(found[0]?.pid, child.pid);
      assert.equal(found[0]?.keepAlive, true);
    } finally {
      child.kill("SIGKILL");
    }
  });
  it("retries once when a real process returns an empty /proc environ during execve while its cmdline is present", async () => {
    const mark = newSessionMark("/test-exec/.run");
    let environReads = 0;
    const fakeProc = {
      readdir: async () => ["42"],
      readFile: async (path: string) => {
        if (path === "/proc/42/environ") {
          environReads += 1;
          return environReads === 1 ? "" : `HOME=/u\0${SESSION_MARK}=${mark}\0`;
        }
        if (path === "/proc/42/cmdline") return "sleep\u0000300\u0000";
        if (path === "/proc/42/stat") return "42 (sleep) S 1 42 42 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100";
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    };
    const found = await new ProcfsSessionProcesses(fakeProc, "/proc").marked(runDirMarks("/test-exec/.run"));
    assert.equal(environReads, 2);
    assert.deepEqual(found.map((entry) => entry.pid), [42]);
  });

  it("finds a detached process by its inherited mark after its parent is gone, and ends it", { skip: process.platform !== "linux" }, async () => {
    const mark = newSessionMark("/test/.run");
    // The shell detaches a sleeper and exits at once, as an agent's `nohup ... &` does.
    const shell = spawn("sh", ["-c", "setsid sleep 300 >/dev/null 2>&1 & echo $!"], { env: { ...process.env, [SESSION_MARK]: mark } });
    const pid = await new Promise<number>((resolve) => shell.stdout.once("data", (chunk: Buffer) => resolve(Number(String(chunk).trim()))));
    await new Promise<void>((resolve) => shell.once("exit", () => resolve()));
    const table = new ProcfsSessionProcesses();

    try {
      const found = await waitUntilFound(table, runDirMarks("/test/.run"), pid);
      assert.deepEqual(found.map((entry) => entry.pid).filter((each) => each === pid), [pid]);
      assert.deepEqual(await table.marked(newSessionMark("/test/.run")), [], "another session's mark finds nothing");

      table.signal(pid, "SIGTERM");
      await waitUntilGone(table, mark);
      table.signal(pid, "SIGTERM"); // an ended process is not an error
    } finally {
      table.signal(pid, "SIGKILL");
    }
  });

  it("finds nothing where there is no /proc", async () => {
    assert.deepEqual(await new ProcfsSessionProcesses(undefined, "/no/such/proc").marked("x"), []);
  });
});

async function waitUntilFound(table: ProcfsSessionProcesses, prefix: string, pid: number) {
  for (let tries = 0; tries < 20; tries += 1) {
    const found = await table.marked(prefix);
    if (found.some((entry) => entry.pid === pid)) return found;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return table.marked(prefix);
}

async function waitUntilGone(table: ProcfsSessionProcesses, mark: string): Promise<void> {
  for (let tries = 0; tries < 100; tries += 1) {
    if ((await table.marked(mark)).length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`processes marked ${mark} still run after SIGTERM`);
}
