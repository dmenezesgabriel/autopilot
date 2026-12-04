import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import type { LoopEvent } from "./event-registry.ts";
import {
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
    return this.live.filter((process) => process.mark.startsWith(prefix)).map(({ pid, argv }) => ({ pid, argv }));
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
});

describe("ProcfsSessionProcesses", () => {
  it("finds a detached process by its inherited mark after its parent is gone, and ends it", { skip: process.platform !== "linux" }, async () => {
    const mark = newSessionMark("/test/.run");
    // The shell detaches a sleeper and exits at once, as an agent's `nohup ... &` does.
    const shell = spawn("sh", ["-c", "setsid sleep 300 >/dev/null 2>&1 & echo $!"], { env: { ...process.env, [SESSION_MARK]: mark } });
    const pid = await new Promise<number>((resolve) => shell.stdout.once("data", (chunk: Buffer) => resolve(Number(String(chunk).trim()))));
    const table = new ProcfsSessionProcesses();

    const found = await table.marked(runDirMarks("/test/.run"));
    assert.deepEqual(found.map((entry) => entry.pid).filter((each) => each === pid), [pid]);
    assert.deepEqual(await table.marked(newSessionMark("/test/.run")), [], "another session's mark finds nothing");

    table.signal(pid, "SIGTERM");
    await waitUntilGone(table, mark);
    table.signal(pid, "SIGTERM"); // an ended process is not an error
  });

  it("finds nothing where there is no /proc", async () => {
    assert.deepEqual(await new ProcfsSessionProcesses(undefined, "/no/such/proc").marked("x"), []);
  });
});

async function waitUntilGone(table: ProcfsSessionProcesses, mark: string): Promise<void> {
  for (let tries = 0; tries < 100; tries += 1) {
    if ((await table.marked(mark)).length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`processes marked ${mark} still run after SIGTERM`);
}
