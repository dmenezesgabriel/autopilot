import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";
import type { MarkedProcess } from "./session-reaper.ts";
import { ProcfsSessionProcesses, SESSION_MARK } from "./session-reaper.ts";
import { MarkedTurnCensus, type MarkedProcessSource } from "./turn-census.ts";

/** A process table the test changes between the start and the end of a turn. */
class FakeMarkedProcesses implements MarkedProcessSource {
  constructor(public live: Array<MarkedProcess & { mark: string }>) {}

  async marked(prefix: string): Promise<MarkedProcess[]> {
    return this.live.filter((entry) => entry.mark.startsWith(prefix)).map(({ pid, argv }) => ({ pid, argv }));
  }
}

describe("MarkedTurnCensus", () => {
  it("tells a process the turn started from one that was already running", async () => {
    const table = new FakeMarkedProcesses([{ pid: 10, argv: ["opencode", "acp"], mark: "run#a" }]);
    const census = new MarkedTurnCensus(table, "run#a");
    await census.begin();
    table.live.push({ pid: 11, argv: ["queue", "make", "check"], mark: "run#a" });

    assert.deepEqual(await census.end(), [
      { pid: 10, command: "opencode acp", startedThisTurn: false },
      { pid: 11, command: "queue make check", startedThisTurn: true },
    ]);
  });

  it("leaves out another session's processes and those that ended during the turn", async () => {
    const table = new FakeMarkedProcesses([
      { pid: 10, argv: ["opencode", "acp"], mark: "run#a" },
      { pid: 20, argv: ["sleep", "9"], mark: "run#b" },
    ]);
    const census = new MarkedTurnCensus(table, "run#a");
    await census.begin();
    table.live = table.live.filter((entry) => entry.pid !== 10);

    assert.deepEqual(await census.end(), []);
  });

  it("finds a real process the turn started and detached", async () => {
    const mark = `turn-census-test#${process.pid}`;
    const census = new MarkedTurnCensus(new ProcfsSessionProcesses(), mark);
    await census.begin();
    const child = spawn("setsid", ["sleep", "30"], { env: { ...process.env, [SESSION_MARK]: mark }, stdio: "ignore" });
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      const found = await census.end();
      assert.deepEqual(found.map(({ command, startedThisTurn }) => ({ command, startedThisTurn })), [
        { command: "sleep 30", startedThisTurn: true },
      ]);
    } finally {
      child.kill("SIGKILL");
    }
  });
});
