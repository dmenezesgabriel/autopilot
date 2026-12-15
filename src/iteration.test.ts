import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { StopReason } from "./decide.ts";
import { runIteration } from "./iteration.ts";
import { ChannelClosedError, RpcError } from "./json-rpc.ts";
import { build, commitsInBypass, TIMING, type Parts } from "./testing/iteration-harness.ts";

describe("runIteration plan follow-up", () => {
  const FOLLOW_UP = "/engineering-mode";
  const APPROVED =
    "The plan below is approved. Carry it out now, in this turn, and verify the result.";

  /** The turn the loop's own declined plan exit produces: cancelled, before any work. */
  const declinesPlanExit =
    ({ ledger }: Parts, plan = "create hi.txt"): (() => StopReason) =>
    () => {
      ledger.apply({ type: "plan_proposed", plan });
      ledger.planDeclined = true;
      return "cancelled";
    };

  it("leaves plan mode itself and sends the approved plan under the follow-up command", async () => {
    const { deps, agent, ledger, events } = build((parts) => [
      declinesPlanExit(parts),
      commitsInBypass(parts),
    ]);
    deps.planFollowUp = FOLLOW_UP;

    const outcome = await runIteration(deps);

    assert.deepEqual(agent.modes, ["plan", "bypassPermissions"]);
    assert.equal(agent.promptTexts()[1], `${FOLLOW_UP}\n\n${APPROVED}\n\ncreate hi.txt`);
    assert.ok(events.some((entry) => isDeepStrictEqual(entry, { type: "plan_approved", via: FOLLOW_UP })));
    assert.equal(ledger.proposedPlan, null);
    assert.equal(ledger.planDeclined, false);
    assert.equal(outcome.kind, "done");
  });

  it("carries a planning command's exit on the approval too when the declined exit ends the turn cancelled", async () => {
    // claude-agent-acp ends the turn `cancelled` on the loop's decline; the report must ride there as well.
    const { deps, agent, events } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "background_started", shellId: "c1", command: "ls docs", toolCallId: null, rawCommand: null, auto: false, outputPath: null });
        parts.ledger.apply({ type: "background_exited", shellId: "c1", exitCode: 2 });
        return declinesPlanExit(parts)();
      },
      commitsInBypass(parts),
    ]);
    deps.planFollowUp = FOLLOW_UP;

    const outcome = await runIteration(deps);

    assert.equal(agent.promptTexts().length, 2);
    assert.ok(!events.map((e) => e.type).includes("awaiting_work"));
    assert.match(agent.promptTexts()[1] ?? "", /create hi\.txt\n\nThe background command `ls docs` exited with code 2\.$/);
    assert.equal(outcome.kind, "done");
  });

  it("approves a declined plan at once and tells the agent how its planning command ended", async () => {
    // devin swe-2-high, 2026-12-11: the exit was unreported, the loop held the plan for it and the
    // agent re-sent its plan exit; the exit's report rides on the approval instead of a turn of its own.
    const { deps, agent, events } = build((parts) => [
      () => {
        parts.ledger.apply({
          type: "background_started",
          shellId: "4bfba1",
          command: "wc -l src/*.ts",
          toolCallId: null,
          rawCommand: null,
          auto: false,
          outputPath: null,
        });
        parts.ledger.apply({ type: "background_exited", shellId: "4bfba1", exitCode: 0 });
        parts.ledger.apply({ type: "plan_proposed", plan: "create hi.txt" });
        parts.ledger.planDeclined = true;
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);
    deps.planFollowUp = FOLLOW_UP;

    const outcome = await runIteration(deps);

    assert.equal(agent.promptTexts().length, 2);
    assert.ok(!events.map((e) => e.type).includes("awaiting_work"));
    assert.equal(
      agent.promptTexts()[1],
      `${FOLLOW_UP}\n\n${APPROVED}\n\ncreate hi.txt\n\nThe background command \`wc -l src/*.ts\` exited with code 0.`,
    );
    assert.equal(outcome.kind, "done");
  });

  it("leaves plan mode into the bypass mode its agent names", async () => {
    const { deps, agent } = build((parts) => [
      declinesPlanExit(parts),
      commitsInBypass(parts),
    ]);
    deps.planFollowUp = FOLLOW_UP;
    deps.bypassMode = "bypass";

    await runIteration(deps);

    assert.deepEqual(agent.modes, ["plan", "bypass"]);
  });

  it("halts, saying why, when the agent refuses the switch to bypass", async () => {
    const { deps, agent, events } = build((parts) => [declinesPlanExit(parts)]);
    deps.planFollowUp = FOLLOW_UP;
    agent.failOn = {
      mode: "bypassPermissions",
      error: new RpcError(-32603, "mode not available"),
    };

    const outcome = await runIteration(deps);

    assert.deepEqual(outcome, {
      kind: "halted",
      reason: "plan approval failed: mode not available",
    });
    assert.ok(!events.map((e) => e.type).includes("plan_approved"));
  });

  it("reports a crash when the channel closes while approving", async () => {
    const { deps, agent } = build((parts) => [declinesPlanExit(parts)]);
    deps.planFollowUp = FOLLOW_UP;
    agent.failOn = {
      mode: "bypassPermissions",
      error: new ChannelClosedError("session/set_config_option"),
    };

    assert.deepEqual(await runIteration(deps), { kind: "crashed" });
  });

  it("still halts on a cancellation the loop did not cause", async () => {
    const { deps, agent } = build(() => [() => "cancelled"]);
    deps.planFollowUp = FOLLOW_UP;

    const outcome = await runIteration(deps);

    assert.deepEqual(outcome, { kind: "halted", reason: "cancelled" });
    assert.deepEqual(agent.modes, ["plan"]);
  });
});

describe("runIteration for an agent whose plan ends its turn", () => {
  const FOLLOW_UP = "/engineering-mode";
  const APPROVED =
    "The plan below is approved. Carry it out now, in this turn, and verify the result.";

  /** A plan-mode turn: the agent says its plan and stops, with no exit request, as opencode's plan agent does. */
  const saysPlan =
    ({ ledger }: Parts, text = "1. create hi.txt\n2. commit"): (() => StopReason) =>
    () => {
      ledger.apply({ type: "agent_message", text });
      return "end_turn";
    };

  it("takes the words of a turn that ended in plan mode as the plan, leaves plan mode and sends it under the follow-up", async () => {
    const { deps, agent, events } = build((parts) => [saysPlan(parts), commitsInBypass(parts)]);
    deps.planFollowUp = FOLLOW_UP;
    deps.planEndsWithTurn = true;

    const outcome = await runIteration(deps);

    assert.deepEqual(agent.modes, ["plan", "bypassPermissions"]);
    assert.equal(agent.promptTexts()[1], `${FOLLOW_UP}\n\n${APPROVED}\n\n1. create hi.txt\n2. commit`);
    assert.ok(events.some((entry) => isDeepStrictEqual(entry, { type: "plan_approved", via: FOLLOW_UP })));
    assert.equal(outcome.kind, "done");
  });

  it("asks the orchestrator, as before, when no follow-up command is configured", async () => {
    const { deps, askReply } = build((parts) => [saysPlan(parts), commitsInBypass(parts)]);
    deps.planEndsWithTurn = true;

    await runIteration(deps);

    assert.deepEqual(askReply.calls[0]?.[0], "plan_not_exited");
  });

  it("leaves an agent that has its own plan exit alone: its words are not a plan", async () => {
    const { deps, askReply } = build((parts) => [saysPlan(parts), commitsInBypass(parts)]);
    deps.planFollowUp = FOLLOW_UP;

    await runIteration(deps);

    assert.deepEqual(askReply.calls[0]?.[0], "plan_not_exited");
  });

  it("does not approve a turn that said nothing", async () => {
    const { deps, askReply } = build((parts) => [saysPlan(parts, "  "), commitsInBypass(parts)]);
    deps.planFollowUp = FOLLOW_UP;
    deps.planEndsWithTurn = true;

    await runIteration(deps);

    assert.deepEqual(askReply.calls[0]?.[0], "plan_not_exited");
  });

  it("does not take a rejected limit's text for a plan", async () => {
    const { deps, agent, ledger } = build(({ ledger }) => [
      () => {
        ledger.apply({ type: "agent_message", text: "usage limit reached" });
        ledger.apply({ type: "rate_limit", status: "rejected", resetsAtMs: null, limitType: null });
        return "end_turn";
      },
    ]);
    deps.planFollowUp = FOLLOW_UP;
    deps.planEndsWithTurn = true;
    deps.timing = { ...TIMING, limitPollMs: 1 };
    deps.yieldOnLimit = () => "stop here";

    await runIteration(deps);

    assert.deepEqual(agent.modes, ["plan"]);
    assert.equal(ledger.proposedPlan, null);
    assert.equal(ledger.planDeclined, false);
  });

  it("does not take the words of a turn that stopped for another reason, such as running out of tokens", async () => {
    const { deps, agent, ledger } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "agent_message", text: "1. half a plan" });
        return "max_tokens";
      },
      commitsInBypass(parts),
    ]);
    deps.planFollowUp = FOLLOW_UP;
    deps.planEndsWithTurn = true;

    const outcome = await runIteration(deps);

    assert.deepEqual(agent.modes, ["plan"]);
    assert.equal(ledger.planDeclined, false);
    assert.equal(outcome.kind, "done");
  });

  it("does not take the words of a turn that ended outside plan mode: there is no plan to approve", async () => {
    const { deps, agent, askReply } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "mode_changed", mode: "bypassPermissions" });
        parts.ledger.apply({ type: "agent_message", text: "I did some work" });
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);
    deps.planFollowUp = FOLLOW_UP;
    deps.planEndsWithTurn = true;

    await runIteration(deps);

    assert.deepEqual(agent.modes, ["plan"]);
    assert.deepEqual(askReply.calls[0]?.[0], "no_commit");
  });

  it("keeps a plan the agent proposed itself", async () => {
    const { deps, agent } = build((parts) => [
      ({ ledger }: Parts = parts) => {
        ledger.apply({ type: "plan_proposed", plan: "the agent's own" });
        ledger.apply({ type: "agent_message", text: "something else" });
        ledger.planDeclined = true;
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);
    deps.planFollowUp = FOLLOW_UP;
    deps.planEndsWithTurn = true;

    await runIteration(deps);

    assert.equal(agent.promptTexts()[1], `${FOLLOW_UP}\n\n${APPROVED}\n\nthe agent's own`);
  });

  // agy writes its plan to a feedback artifact and ends the plan turn with a pointer to that file: four of four
  // measured plan turns on agy 1.5.25 (2026-12-05) did so, so the pointer is not the plan.
  it("approves the plan an agent without a plan exit proposed, not the words it ended the turn with", async () => {
    const { deps, agent } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "plan_proposed", plan: "1. create hi.txt\n2. commit" });
        parts.ledger.apply({ type: "agent_message", text: "I have created the implementation plan at implementation_plan.md." });
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);
    deps.planFollowUp = FOLLOW_UP;
    deps.planEndsWithTurn = true;

    const outcome = await runIteration(deps);

    assert.deepEqual(agent.modes, ["plan", "bypassPermissions"]);
    assert.equal(agent.promptTexts()[1], `${FOLLOW_UP}\n\n${APPROVED}\n\n1. create hi.txt\n2. commit`);
    assert.equal(outcome.kind, "done");
  });
});

describe("runIteration backlog postcondition", () => {
  it("reminds the agent once when its shipping commit left the backlog naming no next row, then finishes", async () => {
    // The second stop keeps the backlog unmarked (the agent judged it finished): one reminder, not two,
    // and no orchestrator round trip, so a finished backlog costs one short turn.
    const { deps, agent, askReply, events } = build((parts) => [commitsInBypass(parts), () => "end_turn"]);
    deps.nextRow = async () => null;

    const outcome = await runIteration(deps);

    assert.equal(askReply.calls.length, 0);
    assert.match(agent.promptTexts()[1] ?? "", /no row marked as the next one/);
    assert.equal(events.filter((event) => event.type === "next_row_reminded").length, 1);
    assert.equal(outcome.kind, "done");
  });

  it("finishes as before when the backlog cannot be read at the finish, leaving it to the next preflight", async () => {
    // A worker that renames or deletes the backlog file in its commit: preflight already holds the loop
    // on an unreadable backlog and reports why; the finish must not throw out of the iteration over it.
    const { deps, askReply, events } = build((parts) => [commitsInBypass(parts)]);
    deps.nextRow = async () => {
      throw new Error("backlog file /repo/docs/backlog.md not found");
    };

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.equal(askReply.calls.length, 0);
    assert.equal(events.filter((event) => event.type === "next_row_reminded").length, 0);
  });

  it("finishes without asking when the backlog still names a next row", async () => {
    const { deps, askReply } = build((parts) => [commitsInBypass(parts)]);
    deps.nextRow = async () => "ROW-2";

    const outcome = await runIteration(deps);

    assert.equal(askReply.calls.length, 0);
    assert.equal(outcome.kind, "done");
  });
});

describe("runIteration finish checks", () => {
  it("reminds the live session when finish checks fail, then finishes once the agent fixes and commits", async () => {
    let calls = 0;
    const { deps, agent, events } = build((parts) => [
      commitsInBypass(parts),
      () => {
        parts.git.headSha = "head-fixed";
        return "end_turn";
      },
    ]);
    deps.checkFinish = async (_startHead, head) => {
      calls += 1;
      return head === "head-fixed" ? [] : [{ name: "doc-drift", findings: "error: missing ADR" }];
    };

    const outcome = await runIteration(deps);

    assert.deepEqual(outcome, { kind: "done", head: "head-fixed" });
    assert.equal(calls, 2);
    assert.match(agent.promptTexts()[1] ?? "", /Finish check\(s\) failed[\s\S]*\[doc-drift\]\nerror: missing ADR/);
    assert.equal(events.filter((e) => e.type === "finish_check_failed").length, 1);
    assert.equal(events.filter((e) => e.type === "finish_check_unresolved").length, 0);
  });

  it("emits finish_check_unresolved and finishes once retries are exhausted", async () => {
    const { deps, events } = build((parts) => [commitsInBypass(parts), () => "end_turn", () => "end_turn"]);
    deps.finishCheckMaxRetries = 1;
    deps.checkFinish = async () => [{ name: "gate-receipt", findings: "unit tier missing" }];

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.equal(events.filter((e) => e.type === "finish_check_failed").length, 1);
    const unresolved = events.find((e) => e.type === "finish_check_unresolved");
    assert.deepEqual(unresolved?.["checks"], ["gate-receipt"]);
    assert.match(String(unresolved?.["findings"]), /unit tier missing/);
  });
});

describe("runIteration", () => {
  it("is done when the agent stopped in bypass with a new commit and a clean tree", async () => {
    const { deps, agent } = build((parts) => [commitsInBypass(parts)]);

    const outcome = await runIteration(deps);

    assert.deepEqual(outcome, { kind: "done", head: "bbb222" });
    assert.deepEqual(agent.modes, ["plan"]);
    assert.deepEqual(agent.promptTexts(), ["run the task"]);
  });

  it("asks the orchestrator, not the clock, when the agent stops while still in plan mode", async () => {
    const { deps, agent, askReply } = build((parts) => [
      () => "end_turn",
      commitsInBypass(parts),
    ]);

    const outcome = await runIteration(deps);

    assert.deepEqual(askReply.calls, [["plan_not_exited", ""]]);
    assert.equal(agent.promptTexts()[1], "Use the existing helper.");
    assert.equal(outcome.kind, "done");
  });

  it("does not call the iteration done while a background command still runs, and tells the agent how it ended", async () => {
    const { deps, agent, ledger, clock, events } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "mode_changed", mode: "bypass" });
        parts.ledger.apply({
          type: "background_started",
          shellId: "19d403",
          command: "pnpm test",
          toolCallId: null,
          rawCommand: null,
          auto: false,
          outputPath: null,
        });
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);
    clock.holdSleepsLongerThanMs = TIMING.backgroundCeilingMs - 1;
    const baseEmit = deps.emit;
    deps.emit = async (event) => {
      await baseEmit(event);
      if (event.type === "awaiting_work") {
        ledger.apply({
          type: "background_exited",
          shellId: "19d403",
          exitCode: 0,
        });
      }
    };

    const outcome = await runIteration(deps);

    assert.ok(events.map((e) => e.type).includes("awaiting_work"));
    assert.ok(agent.promptTexts()[1]?.includes("`pnpm test` exited with code 0"));
    assert.equal(outcome.kind, "done");
  });

  it("tells the agent about a command that exited just before it stopped, without spending a reply round", async () => {
    // The loop decided 170 ms after the exit: nothing ran, nothing was committed.
    const { deps, agent, askReply, events } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "mode_changed", mode: "bypass" });
        parts.ledger.apply({
          type: "background_started",
          shellId: "b1",
          command: "pnpm lint",
          toolCallId: null,
          rawCommand: null,
          auto: false,
          outputPath: null,
        });
        parts.ledger.apply({
          type: "background_exited",
          shellId: "b1",
          exitCode: 0,
        });
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);

    const outcome = await runIteration(deps);

    assert.equal(askReply.calls.length, 0);
    assert.ok(events.some((entry) => isDeepStrictEqual(entry, {
      type: "awaiting_work",
      running: [],
      exitUnreported: true,
    })));
    assert.ok(agent.promptTexts()[1]?.includes("`pnpm lint` exited with code 0"));
    assert.equal(outcome.kind, "done");
  });

  it("tells the agent a background command was killed, not that it exited with a made-up code", async () => {
    const { deps, agent, clock, ledger } = build((parts) => [
      () => {
        parts.ledger.apply({
          type: "background_started",
          shellId: "k1",
          command: "pnpm test",
          toolCallId: null,
          rawCommand: null,
          auto: false,
          outputPath: "/o/k1.output",
        });
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);
    clock.holdSleepsLongerThanMs = TIMING.backgroundCeilingMs - 1;
    const baseEmit = deps.emit;
    deps.emit = async (event) => {
      await baseEmit(event);
      if (event.type === "awaiting_work") {
        ledger.apply({
          type: "background_exited",
          shellId: "k1",
          exitCode: null,
        });
      }
    };

    await runIteration(deps);

    assert.ok(agent.promptTexts()[1]?.includes("`pnpm test` was killed"));
    assert.ok(!agent.promptTexts()[1]?.includes("null"));
  });

  it("ends the iteration as stalled, not a loop halt, when a background command outlives its ceiling", async () => {
    const { deps, clock, events } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "mode_changed", mode: "bypass" });
        parts.ledger.apply({
          type: "background_started",
          shellId: "x",
          command: "pnpm test",
          toolCallId: null,
          rawCommand: null,
          auto: false,
          outputPath: null,
        });
        return "end_turn";
      },
    ]);
    clock.holdSleepsLongerThanMs = TIMING.backgroundCeilingMs + 1;

    const outcome = await runIteration(deps);

    assert.deepEqual(outcome, {
      kind: "stalled",
      reason: "background work outlived its ceiling",
    });
    assert.ok(events.some((entry) => isDeepStrictEqual(entry, {
      type: "possibly_hung",
      running: ["pnpm test"],
    })));
  });

  it("ends the wait as soon as the liveness probe proves a shell exited, without claiming a code", async () => {
    // The devin lost-`terminal_exit` race: the process is gone, the wire stays silent.
    const { deps, agent, ledger } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "mode_changed", mode: "bypass" });
        parts.ledger.apply({
          type: "background_started",
          shellId: "5c76b5",
          command: "pnpm test",
          toolCallId: "call_1",
          rawCommand: "pnpm test | tail -15",
          auto: true,
          outputPath: null,
        });
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);
    deps.probeShellExits = async () => {
      for (const shellId of ledger.deadShellIds(new Set(["bash", "-c"]))) {
        ledger.apply({
          type: "background_exited",
          shellId,
          exitCode: null,
          via: "liveness",
        });
      }
    };

    const outcome = await runIteration(deps);

    const report = agent.promptTexts()[1];
    assert.ok(report?.includes("`pnpm test` finished"));
    assert.ok(report?.includes("exit was never reported"));
    assert.equal(outcome.kind, "done");
  });

  it("keeps waiting, to the ceiling, when the probe still finds the shell's process", async () => {
    const { deps, clock, ledger } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "mode_changed", mode: "bypass" });
        parts.ledger.apply({
          type: "background_started",
          shellId: "a",
          command: "pnpm test",
          toolCallId: "call_1",
          rawCommand: null,
          auto: true,
          outputPath: null,
        });
        return "end_turn";
      },
    ]);
    clock.holdSleepsLongerThanMs = TIMING.backgroundCeilingMs + 1;
    let probes = 0;
    deps.probeShellExits = async () => {
      probes += 1;
      for (const shellId of ledger.deadShellIds(new Set(["pnpm test"]))) {
        ledger.apply({ type: "background_exited", shellId, exitCode: 0 });
      }
    };

    const outcome = await runIteration(deps);

    assert.deepEqual(outcome, {
      kind: "stalled",
      reason: "background work outlived its ceiling",
    });
    assert.ok(probes > 0);
    assert.equal(ledger.isWorking(), true);
  });

  it("waits out a rejected limit the adapter reported and sends continue, not a nudge", async () => {
    // The turn ends normally with the limit text as the agent's last words.
    const { deps, agent, clock, events } = build((parts) => [
      () => {
        parts.ledger.apply({
          type: "rate_limit",
          status: "rejected",
          resetsAtMs: 5 * 60_000,
          limitType: "five_hour",
        });
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);

    const outcome = await runIteration(deps);

    assert.ok(clock.sleeps.includes(5 * 60_000 + TIMING.limitMarginMs));
    assert.ok(events.map((e) => e.type).includes("rate_limited"));
    assert.equal(agent.promptTexts()[1], "continue");
    assert.equal(outcome.kind, "done");
  });

  it("polls with continue when the prompt fails with a limit message and no reset time", async () => {
    const { deps, clock } = build((parts) => [
      () => {
        throw new RpcError(-32000, "Claude usage limit reached");
      },
      commitsInBypass(parts),
    ]);

    await runIteration(deps);

    assert.ok(clock.sleeps.includes(TIMING.limitPollMs));
  });

  it("waits for the reset time its agent's classifier reads from a failure", async () => {
    const { deps, clock } = build((parts) => [
      () => {
        throw new RpcError(
          -32000,
          "Your limit will reset at the top of the hour",
        );
      },
      commitsInBypass(parts),
    ]);
    const wakeAt = new Date(clock.now() + 12 * 60_000);
    deps.classifyError = (error) =>
      error.message.includes("reset") ? { kind: "until", wakeAt } : null;

    await runIteration(deps);

    assert.ok(clock.sleeps.includes(12 * 60_000 + TIMING.limitMarginMs));
  });

  it("retries an unknown error after a backoff, then continues", async () => {
    const { deps, clock, agent } = build((parts) => [
      () => {
        throw new RpcError(-32603, "Internal error");
      },
      commitsInBypass(parts),
    ]);

    const outcome = await runIteration(deps);

    assert.ok(clock.sleeps.includes(30_000));
    assert.equal(agent.promptTexts()[1], "continue");
    assert.equal(outcome.kind, "done");
  });

  it("halts on the weekly limit instead of waiting days", async () => {
    const { deps } = build(() => [
      () => {
        throw new RpcError(-32000, "You've hit your weekly limit");
      },
    ]);

    assert.deepEqual(await runIteration(deps), {
      kind: "halted",
      reason: "weekly_limit",
    });
  });

  it("reports a crash when the channel closes under a prompt", async () => {
    const { deps } = build(() => [
      () => {
        throw new ChannelClosedError("session/prompt");
      },
    ]);

    assert.deepEqual(await runIteration(deps), { kind: "crashed" });
  });

  it("stalls after two replies that did not produce a commit", async () => {
    const { deps, askReply } = build(() => [
      () => "end_turn",
      () => "end_turn",
      () => "end_turn",
    ]);

    const outcome = await runIteration(deps);

    assert.equal(askReply.calls.length, 2);
    assert.equal(outcome.kind, "stalled");
  });
});

describe("runIteration silence watch", () => {
  it("tells the orchestrator once when the agent has been silent too long, and does not cancel", async () => {
    const { deps, agent, clock, events } = build((parts) => [
      () => {
        clock.advance(TIMING.possiblyHungAfterMs + 1);
        clock.tickAll();
        clock.tickAll();
        return commitsInBypass(parts)();
      },
    ]);

    await runIteration(deps);

    assert.equal(events.filter((e) => e.type === "possibly_hung").length, 1);
    assert.equal(agent.cancelCount, 0);
  });

  it("cancels only after silence no working agent produces", async () => {
    const { deps, agent, clock, events } = build(() => [
      () => {
        clock.advance(TIMING.cancelAfterSilenceMs + 1);
        clock.tickAll();
        return "cancelled";
      },
    ]);

    const outcome = await runIteration(deps);

    assert.equal(agent.cancelCount, 1);
    assert.ok(events.map((e) => e.type).includes("hung_cancelled"));
    assert.deepEqual(outcome, { kind: "halted", reason: "cancelled" });
  });

  it("gives up a session that ignores the cancel as crashed, cancelling it once rather than every minute", async () => {
    // Measured 2026-12-01: opencode sent nothing after a prompt for 5.5 hours, ignored 155 cancels (one a minute),
    // and the loop then retried the same dead session; a fresh session is what the orchestrator expected.
    const { deps, agent, clock, events } = build(() => [
      () => {
        clock.advance(TIMING.cancelAfterSilenceMs + 1);
        clock.tickAll();
        clock.advance(TIMING.watchEveryMs);
        clock.tickAll();
        return new Promise<StopReason>(() => {});
      },
    ]);

    const outcome = await runIteration(deps);

    assert.deepEqual(outcome, { kind: "crashed" });
    assert.equal(agent.cancelCount, 1);
    assert.equal(events.filter((e) => e.type === "hung_cancelled").length, 1);
  });

  it("starts the silence clock with the turn, not with the last frame of an earlier one", async () => {
    const { deps, agent, clock } = build((parts) => [
      () => {
        clock.tickAll();
        return commitsInBypass(parts)();
      },
    ]);
    clock.advance(TIMING.cancelAfterSilenceMs * 2);

    await runIteration(deps);

    assert.equal(agent.cancelCount, 0);
  });

  it("does not emit possibly_hung or cancel while waiting for an orchestrator answer", async () => {
    const { deps, agent, clock, events } = build((parts) => [
      () => {
        parts.ledger.enterQuestion();
        clock.advance(TIMING.cancelAfterSilenceMs + 1);
        clock.tickAll();
        parts.ledger.leaveQuestion(clock.now());
        clock.tickAll();
        return commitsInBypass(parts)();
      },
    ]);

    await runIteration(deps);

    assert.equal(events.filter((e) => e.type === "possibly_hung").length, 0);
    assert.equal(agent.cancelCount, 0);
  });

  it("gives a running foreground command its own silence threshold and names it when exceeded", async () => {
    const commandThreshold = TIMING.possiblyHungAfterMs * 2;
    const { deps, clock, events } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "tool_command", toolCallId: "t1", command: "jobq gate.sh" });
        clock.advance(TIMING.possiblyHungAfterMs + 1);
        clock.tickAll();
        assert.equal(events.filter((e) => e.type === "possibly_hung").length, 0);
        clock.advance(TIMING.possiblyHungAfterMs);
        clock.tickAll();
        return commitsInBypass(parts)();
      },
    ]);
    deps.timing = { ...TIMING, possiblyHungCommandAfterMs: commandThreshold };

    await runIteration(deps);

    const hung = events.filter((e) => e.type === "possibly_hung");
    assert.equal(hung.length, 1);
    assert.deepEqual(hung[0]?.["running"], ["jobq gate.sh"]);
  });
});

describe("runIteration turn census", () => {
  it("journals, at each turn's end, the session's processes the turn left running", async () => {
    const job = { pid: 11, ppid: 10, command: "queue make check", startedThisTurn: true, startedThisSession: true, descendant: true };
    const { deps, events, census } = build((parts) => [
      () => {
        parts.census.running = [job];
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);

    await runIteration(deps);

    const types = events.map((entry) => entry.type);
    assert.equal(census.begun, 2);
    assert.deepEqual(events.find((entry) => entry.type === "turn_processes"), { type: "turn_processes", processes: [job] });
    assert.equal(types[types.indexOf("turn_processes") - 1], "turn_ended");
  });

  it("awaits a started descendant job instead of asking for a reply, then prompts the agent once it exits", async () => {
    const job = { pid: 55, ppid: 10, command: "bash scripts/gate.sh", startedThisTurn: true, startedThisSession: true, descendant: true };
    let polls = 0;
    const { deps, events, askReply, agent, census } = build((parts) => [
      () => {
        parts.ledger.mode = "bypass";
        parts.git.clean = false;
        parts.census.running = [job];
        return "end_turn";
      },
      () => {
        parts.git.clean = true;
        parts.census.running = [];
        return commitsInBypass(parts)();
      },
    ]);
    const origEnd = census.end.bind(census);
    census.end = async () => {
      polls += 1;
      // 1st call: turn end sees job running; 2nd call: still running; 3rd call: job exited
      if (polls >= 3) census.running = [];
      return origEnd();
    };

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.equal(askReply.calls.length, 0);
    assert.deepEqual(events.find((e) => e.type === "awaiting_work"), {
      type: "awaiting_work",
      running: ["bash scripts/gate.sh"],
      exitUnreported: false,
    });
    assert.match(agent.promptTexts()[1] ?? "", /background work.*finished/i);
  });

  // one repository's reply r91 (2026-12-10): a queued build started a turn earlier was still running when the agent ended its turn
  // again without a commit; the loop asked the orchestrator, who replied "block on your own job".
  it("awaits a job an earlier turn of the session started, instead of asking for a reply", async () => {
    const build_ = { pid: 174253, ppid: 174248, command: "bash jobq scripts/gradlew-jbr :app:assembleDebug", startedThisTurn: false, startedThisSession: true, descendant: true };
    const { deps, events, askReply, census } = build((parts) => [
      () => {
        parts.ledger.mode = "bypass";
        parts.census.running = [build_];
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);
    const origEnd = census.end.bind(census);
    let polls = 0;
    census.end = async () => {
      polls += 1;
      if (polls >= 2) census.running = [];
      return origEnd();
    };

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.equal(askReply.calls.length, 0);
    assert.deepEqual(events.find((e) => e.type === "awaiting_work")?.["running"], ["bash jobq scripts/gradlew-jbr :app:assembleDebug"]);
  });

  it("does not await a reparented daemon or an ignored harness helper daemon", async () => {
    const daemon = { pid: 66, ppid: 1, command: "adb fork-server", startedThisTurn: true, startedThisSession: true, descendant: false };
    const helper = { pid: 67, ppid: 10, command: "/cache/opencode-pty daemon", startedThisTurn: true, startedThisSession: true, descendant: true };
    const { deps, events, askReply } = build((parts) => [
      () => {
        parts.ledger.mode = "bypass";
        parts.git.clean = false;
        parts.census.running = [daemon, helper];
        return "end_turn";
      },
      () => {
        parts.git.clean = true;
        return commitsInBypass(parts)();
      },
    ]);
    deps.ignoreTurnProcess = /\bopencode-pty\b.*\bdaemon\b/;

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.equal(askReply.calls.length, 1);
    assert.equal(events.some((e) => e.type === "awaiting_work"), false);
  });

  it("ends the iteration as stalled when a descendant background job outlives the background ceiling", async () => {
    const job = { pid: 77, ppid: 10, command: "bash scripts/hung.sh", startedThisTurn: true, startedThisSession: true, descendant: true };
    const { deps, events } = build((parts) => [
      () => {
        parts.ledger.mode = "bypass";
        parts.git.clean = false;
        parts.census.running = [job];
        return "end_turn";
      },
    ]);

    const outcome = await runIteration(deps);

    assert.deepEqual(outcome, { kind: "stalled", reason: "background work outlived its ceiling" });
    assert.deepEqual(events.find((e) => e.type === "possibly_hung"), {
      type: "possibly_hung",
      running: ["bash scripts/hung.sh"],
    });
  });
});

describe("runIteration operator steer during a wait for background work", () => {
  const STEER = { text: "Stop waiting: the job is dead; check it and continue.", why: "exit lost" };

  it("delivers a steer while it waits on a background shell, and releases the shell it waited on", async () => {
    // 2026-12-12: a steer queued while the loop waited on a shell whose exit was lost sat
    // undelivered until a restart; a steer is the operator's way out of a wait that will not end.
    let steered = false;
    const { deps, agent, events, ledger } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "mode_changed", mode: "bypass" });
        parts.ledger.apply({ type: "background_started", shellId: "s1", command: "jobq make check", toolCallId: null, rawCommand: null, auto: false, outputPath: null });
        return "end_turn";
      },
      () => {
        parts.ledger.apply({ type: "background_exited", shellId: "s1", exitCode: 0 });
        return commitsInBypass(parts)();
      },
    ]);
    deps.pollSteer = async () => (steered ? null : ((steered = true), STEER));

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.equal(agent.promptTexts()[1], `${STEER.text}\n\nThe loop no longer waits for \`jobq make check\`: if it still runs, check it yourself before you rely on its result.`);
    assert.deepEqual(events.find((e) => e.type === "turn_steered"), { type: "turn_steered", text: STEER.text, why: STEER.why, released: ["jobq make check"] });
    assert.ok(events.findIndex((e) => e.type === "awaiting_work") < events.findIndex((e) => e.type === "turn_steered"));
    assert.equal(ledger.isWorking(), false);
  });

  it("delivers a steer while it waits on a job the census found, for harnesses without background shells", async () => {
    const job = { pid: 77, ppid: 10, command: "bash scripts/gate.sh", startedThisTurn: true, startedThisSession: true, descendant: true };
    let steered = false;
    const { deps, agent, events } = build((parts) => [
      () => {
        parts.ledger.mode = "bypass";
        parts.git.clean = false;
        parts.census.running = [job];
        return "end_turn";
      },
      () => {
        parts.git.clean = true;
        parts.census.running = [];
        return commitsInBypass(parts)();
      },
    ]);
    deps.pollSteer = async () => (steered ? null : ((steered = true), STEER));

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.equal(agent.promptTexts()[1], STEER.text);
    assert.equal(events.filter((e) => e.type === "turn_steered").length, 1);
  });

  it("is a way out of a wait on a shell whose exit was lost: after the steered turn the loop does not wait on it again", async () => {
    // f1d710's shape: the shell's exit never comes and its process is gone (the census finds nothing).
    let steered = false;
    const { deps, agent, events } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "mode_changed", mode: "bypass" });
        parts.ledger.apply({ type: "background_started", shellId: "f1", command: "for i in $(seq 1 90); do sleep 60; done", toolCallId: null, rawCommand: null, auto: false, outputPath: null });
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);
    deps.pollSteer = async () => (steered ? null : ((steered = true), STEER));

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.match(agent.promptTexts()[1] ?? "", /^Stop waiting: the job is dead; check it and continue\.\n\nThe loop no longer waits for `for i in \$\(seq 1 90\); do sleep 60; done`/);
    assert.equal(events.filter((e) => e.type === "awaiting_work").length, 1);
    assert.ok(!events.some((e) => e.type === "possibly_hung"));
  });

  it("waits on as before when no steer comes", async () => {
    const { deps, agent, events } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "mode_changed", mode: "bypass" });
        parts.ledger.apply({ type: "background_started", shellId: "s2", command: "pnpm test", toolCallId: null, rawCommand: null, auto: false, outputPath: null });
        return "end_turn";
      },
      commitsInBypass(parts),
    ]);
    const baseEmit = deps.emit;
    deps.emit = async (event) => {
      await baseEmit(event);
      if (event.type === "awaiting_work") deps.ledger.apply({ type: "background_exited", shellId: "s2", exitCode: 0 });
    };
    deps.pollSteer = async () => null;

    await runIteration(deps);

    assert.ok(!events.some((e) => e.type === "turn_steered"));
    assert.match(agent.promptTexts()[1] ?? "", /`pnpm test` exited with code 0/);
  });

  it("carries any already-finished unreported shell exit on the steer prompt so no surprise await_work turn follows", async () => {
    let steered = false;
    const { deps, agent, events } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "mode_changed", mode: "bypass" });
        parts.ledger.apply({ type: "background_started", shellId: "done1", command: "pnpm lint", toolCallId: null, rawCommand: null, auto: false, outputPath: null });
        parts.ledger.apply({ type: "background_started", shellId: "lost2", command: "jobq gate", toolCallId: null, rawCommand: null, auto: false, outputPath: null });
        parts.ledger.apply({ type: "background_exited", shellId: "done1", exitCode: 1 });
        return "end_turn";
      },
      () => "end_turn",
      commitsInBypass(parts),
    ]);
    deps.pollSteer = async () => (steered ? null : ((steered = true), STEER));

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.match(agent.promptTexts()[1] ?? "", /The loop no longer waits for `jobq gate`/);
    assert.match(agent.promptTexts()[1] ?? "", /The background command `pnpm lint` exited with code 1\./);
    assert.equal(events.filter((e) => e.type === "awaiting_work").length, 1);
  });
});

describe("runIteration operator steer", () => {
  it("cancels the active turn on a steer, journals turn_steered, and sends the redirect in the same session", async () => {
    let steerSent = false;
    const { deps, agent, clock, events, askReply } = build((parts) => [
      async () => {
        parts.ledger.mode = "bypass";
        clock.tickAll();
        // Let the async steer poller resolve and call agent.cancel().
        await Promise.resolve();
        await Promise.resolve();
        return "cancelled" as const;
      },
      commitsInBypass(parts),
    ]);
    deps.pollSteer = async () => {
      if (steerSent) return null;
      steerSent = true;
      return { text: "Stop that test; run unit tests instead.", why: "tablet unplugged" };
    };

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.equal(agent.cancelCount, 1);
    assert.equal(askReply.calls.length, 0);
    assert.equal(agent.promptTexts()[1], "Stop that test; run unit tests instead.");
    assert.deepEqual(events.find((e) => e.type === "turn_steered"), {
      type: "turn_steered",
      text: "Stop that test; run unit tests instead.",
      why: "tablet unplugged",
    });
  });

  it("abandons as crashed if an agent ignores the steer cancel past the next silence tick", async () => {
    let steerSent = false;
    const { deps, agent, clock } = build(() => [
      () => new Promise(() => {
        // Trigger steer poll, then advance to the next silence tick without settling prompt().
        clock.tickAll();
        setTimeout(() => {
          clock.advance(TIMING.watchEveryMs);
          clock.tickAll();
        }, 10);
      }),
    ]);
    deps.pollSteer = async () => {
      if (steerSent) return null;
      steerSent = true;
      return { text: "Redirect now" };
    };

    const outcome = await runIteration(deps);

    assert.equal(agent.cancelCount, 1);
    assert.deepEqual(outcome, { kind: "crashed" });
  });
});
