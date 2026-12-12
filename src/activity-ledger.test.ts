import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActivityLedger } from "./activity-ledger.ts";

describe("ActivityLedger", () => {
  it("is idle before anything starts", () => {
    assert.equal(new ActivityLedger().isWorking(), false);
  });

  it("does not count a foreground tool call, even one that never reports again", () => {
    // A tool blocked by a hook arrives already failed and gets no later update.
    const ledger = new ActivityLedger();

    ledger.apply({
      type: "tool_started",
      toolCallId: "blocked",
      title: "Hook block: tool-guard (pre_tool)",
    });

    assert.equal(ledger.isWorking(), false);
    assert.deepEqual(ledger.runningCommands(), []);
  });

  it("tracks active foreground shell commands for silence diagnostics without making isWorking true", () => {
    const ledger = new ActivityLedger();

    ledger.apply({ type: "tool_command", toolCallId: "t1", command: "jobq gate.sh" });
    assert.equal(ledger.isWorking(), false);
    assert.deepEqual(ledger.runningForegroundCommands(), ["jobq gate.sh"]);

    ledger.apply({ type: "tool_finished", toolCallId: "t1" });
    assert.deepEqual(ledger.runningForegroundCommands(), []);

    ledger.apply({ type: "tool_command", toolCallId: "t2", command: "sleep 60" });
    ledger.apply({
      type: "background_started",
      shellId: "s1",
      toolCallId: "t2",
      command: "sleep 60",
      rawCommand: null,
      auto: true,
      outputPath: null,
    });
    assert.deepEqual(ledger.runningForegroundCommands(), []);

    ledger.apply({ type: "tool_command", toolCallId: "t3", command: "leftover" });
    ledger.startTurn();
    assert.deepEqual(ledger.runningForegroundCommands(), []);
  });

  it("tracks whether a question is awaiting an orchestrator answer and resets lastFrameAtMs when answered", () => {
    const ledger = new ActivityLedger();
    assert.equal(ledger.isAwaitingAnswer(), false);

    ledger.enterQuestion();
    assert.equal(ledger.isAwaitingAnswer(), true);

    ledger.leaveQuestion(9_000);
    assert.equal(ledger.isAwaitingAnswer(), false);
    assert.equal(ledger.lastFrameAtMs, 9_000);
  });

  it("keeps working after the turn when a background shell has not exited", () => {
    const ledger = new ActivityLedger();
    ledger.apply({
      type: "background_started",
      shellId: "19d403",
      command: "sleep 45",
      toolCallId: null,
      rawCommand: null,
      auto: false,
      outputPath: "/o/task.output",
    });

    assert.equal(ledger.isWorking(), true);
    assert.deepEqual(ledger.runningCommands(), ["sleep 45"]);
  });

  it("reports each finished background command once, with its exit code", () => {
    const ledger = new ActivityLedger();
    ledger.apply({
      type: "background_started",
      shellId: "a",
      command: "pnpm test",
      toolCallId: null,
      rawCommand: null,
      auto: false,
      outputPath: "/o/task.output",
    });

    ledger.apply({ type: "background_exited", shellId: "a", exitCode: 1 });

    assert.equal(ledger.isWorking(), false);
    assert.deepEqual(ledger.drainFinishedShells(), [
      { command: "pnpm test", exitCode: 1, via: null },
    ]);
    assert.deepEqual(ledger.drainFinishedShells(), []);
  });

  it("knows a command exited that the agent has not been told about, until it is reported", () => {
    const ledger = new ActivityLedger();
    ledger.apply({
      type: "background_started",
      shellId: "a",
      command: "pnpm test",
      toolCallId: null,
      rawCommand: null,
      auto: false,
      outputPath: "/o/task.output",
    });
    assert.equal(ledger.hasUnreportedExit(), false);

    ledger.apply({ type: "background_exited", shellId: "a", exitCode: 0 });
    assert.equal(ledger.hasUnreportedExit(), true);

    ledger.drainFinishedShells();
    assert.equal(ledger.hasUnreportedExit(), false);
  });

  it("ignores the exit of a shell that never went to the background", () => {
    const ledger = new ActivityLedger();

    ledger.apply({
      type: "background_exited",
      shellId: "foreground",
      exitCode: 0,
    });

    assert.deepEqual(ledger.drainFinishedShells(), []);
  });

  it("resolves whenIdle only after the last running work ends", async () => {
    const ledger = new ActivityLedger();
    ledger.apply({
      type: "background_started",
      shellId: "a",
      command: "pnpm test",
      toolCallId: null,
      rawCommand: null,
      auto: false,
      outputPath: "/o/task.output",
    });
    let released = false;
    const idle = ledger.whenIdle().then(() => {
      released = true;
    });

    await Promise.resolve();
    assert.equal(released, false);
    ledger.apply({ type: "background_exited", shellId: "a", exitCode: 0 });
    await idle;

    assert.equal(released, true);
  });

  it("collects the agent's words per turn", () => {
    const ledger = new ActivityLedger();
    ledger.apply({ type: "agent_message", text: "Which " });
    ledger.apply({ type: "agent_message", text: "one?" });
    assert.equal(ledger.lastMessage(), "Which one?");

    ledger.startTurn();

    assert.equal(ledger.lastMessage(), "");
  });

  it("tracks the mode and the proposed plan", () => {
    const ledger = new ActivityLedger();

    ledger.apply({ type: "mode_changed", mode: "plan" });
    ledger.apply({ type: "plan_proposed", plan: "create hi.txt" });

    assert.equal(ledger.mode, "plan");
    assert.equal(ledger.proposedPlan, "create hi.txt");
  });
});

describe("ActivityLedger rate limit", () => {
  const rejected = {
    type: "rate_limit",
    status: "rejected",
    resetsAtMs: 1_800_000_000_000,
    limitType: "five_hour",
  } as const;

  it("turns a rejected reading into a verdict until its reset time", () => {
    const ledger = new ActivityLedger();

    ledger.apply(rejected);

    assert.deepEqual(ledger.rateLimitVerdict(), {
      kind: "until",
      wakeAt: new Date(1_800_000_000_000),
    });
  });

  it("clears the verdict when the account is allowed again or a new turn starts", () => {
    const ledger = new ActivityLedger();
    ledger.apply(rejected);
    ledger.apply({ ...rejected, status: "allowed" });
    assert.equal(ledger.rateLimitVerdict(), null);

    ledger.apply(rejected);
    ledger.startTurn();

    assert.equal(ledger.rateLimitVerdict(), null);
  });
});

describe("ActivityLedger.apply news", () => {
  it("reports a mode change once, however many frames repeat it", () => {
    const ledger = new ActivityLedger();

    assert.equal(ledger.apply({ type: "mode_changed", mode: "plan" }), true);
    assert.equal(ledger.apply({ type: "mode_changed", mode: "plan" }), false);
    assert.equal(ledger.apply({ type: "mode_changed", mode: "bypass" }), true);
  });

  it("reports a background start once and an exit only for a shell it saw start", () => {
    const ledger = new ActivityLedger();
    const start = {
      type: "background_started",
      shellId: "a",
      command: "run the suite",
      toolCallId: null,
      rawCommand: null,
      auto: false,
      outputPath: "/o/task.output",
    } as const;

    assert.equal(ledger.apply(start), true);
    assert.equal(ledger.apply(start), false);
    assert.equal(ledger.apply({ type: "background_exited", shellId: "a", exitCode: 0 }), true);
    assert.equal(ledger.apply({ type: "background_exited", shellId: "a", exitCode: 0 }), false);
    assert.equal(ledger.apply({
        type: "background_exited",
        shellId: "foreground",
        exitCode: 0,
      }), false);
  });
});

describe("ActivityLedger releasing what an operator's steer stops awaiting", () => {
  const started = (shellId: string, command: string) => ({
    type: "background_started" as const, shellId, command, toolCallId: null, rawCommand: null, auto: false, outputPath: null,
  });

  it("stops tracking every running shell, returns their commands, and ignores a later exit for them", async () => {
    const ledger = new ActivityLedger();
    ledger.apply(started("a", "jobq make check"));
    ledger.apply(started("b", "sleep 60"));
    const idle = ledger.whenIdle();

    const released = ledger.releaseRunning();
    ledger.apply({ type: "background_exited", shellId: "a", exitCode: 0 });

    assert.deepEqual(released, ["jobq make check", "sleep 60"]);
    assert.equal(ledger.isWorking(), false);
    await idle;
    assert.deepEqual(ledger.drainFinishedShells(), []);
  });
});

describe("ActivityLedger liveness probe", () => {
  const started = (shellId: string, fields: Record<string, unknown>) => ({
    type: "background_started" as const,
    shellId,
    command: "sleep 45",
    toolCallId: "t1",
    rawCommand: null,
    auto: true,
    outputPath: null,
    ...fields,
  });

  it("rules an auto-backgrounded shell dead when no candidate is in live argv", () => {
    const ledger = new ActivityLedger();
    ledger.apply(started("a", { command: "sleep 45", rawCommand: "sleep 45 | tail -5" }));

    assert.deepEqual(ledger.deadShellIds(new Set(["bash", "-c"])), ["a"]);
    assert.equal(
      ledger.deadShellIds(new Set(["sleep 45 | tail -5"])).length,
      0,
    );
    assert.equal(ledger.deadShellIds(new Set(["sleep 45"])).length, 0);
  });

  it("never rules on a shell the agent itself sent to the background", () => {
    // Measured on a real devin session (2026-12-12): devin starts a requested shell as a bare
    // `bash -c <command>`, and bash replaces itself with the last simple command, so the command string
    // leaves every argv while the job runs. Ruling on it ended 3 of 5 live 45 s jobs at once (df4d145,
    // reverted). A lost exit here waits out the ceiling instead: a wait, never a false "it ended".
    const ledger = new ActivityLedger();
    ledger.apply(started("a", { auto: false }));

    assert.deepEqual(ledger.deadShellIds(new Set()), []);
  });

  it("never rules on a shell with no candidate command strings", () => {
    const ledger = new ActivityLedger();
    ledger.apply(started("a", { command: "", rawCommand: null }));

    assert.deepEqual(ledger.deadShellIds(new Set()), []);
  });

  it("records a liveness-proven exit with no code and marks the shell finished", () => {
    const ledger = new ActivityLedger();
    ledger.apply(started("a", {}));

    ledger.apply({
      type: "background_exited",
      shellId: "a",
      exitCode: null,
      via: "liveness",
    });

    assert.equal(ledger.isWorking(), false);
    assert.deepEqual(ledger.drainFinishedShells(), [
      { command: "sleep 45", exitCode: null, via: "liveness" },
    ]);
  });
});
