import type { LoopEvent } from "./event-registry.ts";
import type { ActivityLedger, FinishedShell } from "./activity-ledger.ts";
import type { Clock } from "./clock.ts";
import {
  decide,
  PLAN_MODE,
  type Decision,
  type ReplyReason,
  type StopReason,
  type TurnEnd,
  type World,
} from "./decide.ts";
import type { PromptBlock } from "./acp-agent.ts";
import type { AgentChoice } from "./agent-choice.ts";
import { ChannelClosedError, RpcError } from "./json-rpc.ts";
import type { LimitProbe } from "./limit-probe.ts";

import type { AgentError, RateLimitVerdict } from "./rate-limit.ts";
import type { IterationTiming } from "./iteration-timing.ts";
import { startedDescendants, type TurnCensus, type TurnProcess } from "./turn-census.ts";
import { formatFinishFailurePrompt, type FinishCheckFailure } from "./finish-checks.ts";

/** The live agent session an iteration drives; `AcpAgent` satisfies it after `newSession`. */
export interface AgentSession {
  setMode(mode: string): Promise<void>;
  prompt(blocks: PromptBlock[]): Promise<StopReason>;
  cancel(): void;
}

export interface GitProbe {
  head(): Promise<string>;
  isClean(): Promise<boolean>;
}

export interface IterationDeps {
  agent: AgentSession;
  ledger: ActivityLedger;
  git: GitProbe;
  clock: Clock;
  askReply(why: ReplyReason, lastMessage: string): Promise<string>;
  emit(event: LoopEvent): Promise<void>;
  openingPrompt: PromptBlock[];
  /** Orders opened since the session was last given any, as prompt text, or null; asked before every prompt after the opening one. */
  newOrders(): Promise<string | null>;
  /** Command (for example a slash-command skill) the approved plan is sent under; null leaves plan approval to the agent's own exit. */
  planFollowUp: string | null;
  /**
   * Whether the agent has no plan-exit request, so that the end of a turn it spent in plan mode is its plan
   * (opencode's plan agent is read-only and states the plan in its message, then stops). Needs `planFollowUp`:
   * without a command to carry the plan, the loop asks the orchestrator as it does for any other stop in plan mode.
   */
  planEndsWithTurn: boolean;
  timing: IterationTiming;
  /** The mode an approved plan is carried out in, by the agent's own name for it. */
  bypassMode: string;
  /** A prompt error that is a usage limit, or null when it is some other failure. */
  classifyError(error: AgentError, now: Date): RateLimitVerdict | null;
  /** Tells, without a request, when the account is usable again; null waits for the agent's own reset time. */
  limitProbe: LimitProbe | null;
  /**
   * Proves the exit of auto-backgrounded shells from the kernel process table,
   * for an agent whose exit notification can be lost; null trusts the agent's
   * own report. Runs while the loop waits for background work, never while the
   * turn itself runs.
   */
  probeShellExits: (() => Promise<void>) | null;
  /** The reason a workflow gives for ending the iteration instead of waiting out a limit, or null to wait. */
  yieldOnLimit(wakeAt: string): string | null;
  /**
   * When the limit qualifies for the fallback chain, marks the session's choice limited and answers with
   * what happened: the session now runs on another element of its harness, or the iteration yields with
   * the reason the journal carries. Null leaves the decision alone (the wait is slept off in-session, or
   * the iteration halts as it always did).
   */
  rotateOnLimit(limit: RateLimitVerdict, now: Date): Promise<LimitResponse | null>;
  /**
   * Before each turn: moves the session back up its chain when a better element's mark has expired, and
   * says so; null when it stays. The turn itself is the probe, so a rejected one costs a single request.
   */
  probePreferred(now: Date): Promise<ModelSwitch | null>;
  /** Called after a turn stops without hitting a usage limit, so consecutive limit backoff resets. */
  recordTurnSuccess?(): Promise<void>;
  /** Reads, around each turn, which of the session's processes the turn left running, for the journal. */
  turnCensus: TurnCensus;
  /** Long-lived harness helper commands excluded from descendant background-work detection. */
  ignoreTurnProcess?: RegExp;
  /** Polls for an operator-requested mid-turn redirect (`autopilot steer`); consumes it once read. */
  pollSteer?(): Promise<{ text: string; why?: string } | null>;
  /** The backlog's next row as of now, when the iteration began on one; absent, the finish has no backlog postcondition. */
  nextRow?: (() => Promise<string | null>) | null;
  /** Deterministic pre-finish invariants run before `iteration_done`, while the live session can still fix failures. */
  checkFinish?: (startHead: string, head: string) => Promise<FinishCheckFailure[]>;
  /** Maximum in-session reminder turns allowed when `checkFinish` reports failures (default 2). */
  finishCheckMaxRetries?: number;
}

/** A session that now runs on another choice of the same harness, context kept. */
export type ModelSwitch = { from: AgentChoice; to: AgentChoice };

/** What the fallback chain did about a usage limit that qualified for it. */
export type LimitResponse =
  /** The session runs on another chain element in place: carry on with `continue`, no sleep, no new session. */
  | ({ kind: "switched"; wakeAt: string } & ModelSwitch)
  /** End the iteration; the next session starts on the chain's next element. */
  | { kind: "yield"; wakeAt: string; reason: string };

export type IterationOutcome =
  | { kind: "done"; head: string }
  | { kind: "stalled"; reason: string }
  | { kind: "halted"; reason: string }
  /** A workflow ended the iteration on purpose (to run the next session on another agent); the work stays in the tree. */
  | {
      kind: "yielded";
      reason: string;
      /**
       * Set when the fallback chain ended the iteration. The next iteration boundary then waits until a chain
       * element's mark expires, and every mark outlasts `min_wait_minutes`, so repeating this cannot spin and
       * is not a lack of progress. A workflow handler's yield moves to another agent without waiting, so it
       * carries no such promise.
       */
      viaChain?: true;
    }
  | { kind: "crashed" };

const CONTINUE: PromptBlock[] = [{ type: "text", text: "continue" }];

/** Sent once when the iteration's commits left the backlog naming no next row; the loop would stop on it. */
const NEXT_ROW_REMINDER =
  "Your commits left the backlog with no row marked as the next one, so the loop would stop. If open rows remain, move the next marker onto the next row in a commit, then stop. If the backlog is finished, say so and stop.";
// Worded as an instruction to act: "Plan:" as a label made the agent read the
// follow-up as another request to plan (measured on claude-agent-acp 0.91.0).
const PLAN_APPROVED_NOTICE =
  "The plan below is approved. Carry it out now, in this turn, and verify the result.";

/**
 * Drives one fresh session from the opening prompt to a verified commit. Every
 * step follows the agent's own signals through {@link decide}; the iteration
 * is done only when the agent stopped, nothing it started is still running,
 * it left plan mode, and git shows a new commit with a clean tree.
 */
export async function runIteration(
  deps: IterationDeps,
): Promise<IterationOutcome> {
  const { agent, ledger, git } = deps;
  await agent.setMode(PLAN_MODE);
  ledger.mode = PLAN_MODE;
  const headBefore = await git.head();
  let prompt = deps.openingPrompt;
  let rounds: Rounds = { replyRounds: 0, errorRetries: 0, nextRowReminded: false };
  let finishCheckRetries = 0;
  for (;;) {
    const gone = await probeUp(deps);
    if (gone !== null) return gone;
    await deps.turnCensus.begin();
    const { end, steered } = await runTurn(deps, prompt);
    const head = await git.head();
    const limit = limitOf(deps, end);
    if (limit === null && end.kind === "stopped") await deps.recordTurnSuccess?.();
    if (limit === null) adoptPlanSaid(deps, end);
    const processes = await deps.turnCensus.end();
    const descendants = startedDescendants(processes, deps.ignoreTurnProcess);
    const decision = decide(
      end,
      await worldOf(deps, {
        limit,
        commitsMade: head !== headBefore,
        rounds,
        descendantWork: descendants.length > 0,
        steered: steered !== null,
      }),
    );
    await deps.emit({
      type: "turn_ended",
      end: describeEnd(end),
      decision: decision.do,
    });
    // Emitted right after `turn_ended` so the turn's own pair stays adjacent in the journal.
    await deps.emit({ type: "turn_processes", processes });
    // A limit verdict decides every path it takes (wait, poll or halt), so the
    // fallback consult goes here, once, ahead of whichever the decision is.
    // A turn that crashed has no session left to move: `decide` already chose to crash.
    const chained = limit === null || end.kind === "crashed" ? null : await consultChain(deps, limit);
    rounds = roundsAfter(rounds, decision);
    const next = chained ?? (await act(deps, decision, headBefore, head, descendants, steered, () => {
      finishCheckRetries += 1;
      return finishCheckRetries;
    }, finishCheckRetries));
    if ("outcome" in next) return next.outcome;
    prompt = withText(next.prompt, await deps.newOrders());
  }
}

/** The prompt with one more text block after it, or the prompt as it is when there is no text. */
function withText(prompt: PromptBlock[], text: string | null): PromptBlock[] {
  if (text === null) return prompt;
  return [...prompt, { type: "text", text }];
}

/**
 * How many times this iteration has asked the agent for a reply, how many errors in a row it has retried,
 * and whether it already reminded the agent of a lost next row: reminded once, an agent that leaves the backlog
 * unmarked judged it finished, and the loop finishes.
 */
type Rounds = { replyRounds: number; errorRetries: number; nextRowReminded: boolean };

/** A reply round counts for the whole iteration; an error retry streak ends at the first turn that is not retried. */
function roundsAfter(rounds: Rounds, decision: Decision): Rounds {
  return {
    replyRounds: rounds.replyRounds + (decision.do === "ask_reply" ? 1 : 0),
    errorRetries: decision.do === "retry" ? rounds.errorRetries + 1 : 0,
    nextRowReminded: rounds.nextRowReminded || decision.do === "remind_next_row",
  };
}

/**
 * Whether the iteration's commits left the backlog naming no next row, reminded at most once. Read only
 * after a commit, so a turn that changed nothing reads no backlog.
 *
 * @example await nextRowLost(deps, { commitsMade: true, rounds }) // => true when nextRow() reads null
 */
async function nextRowLost(deps: IterationDeps, turn: { commitsMade: boolean; rounds: Rounds }): Promise<boolean> {
  if (!deps.nextRow || !turn.commitsMade || turn.rounds.nextRowReminded) return false;
  // A backlog the commit renamed or deleted cannot be read: that is no lost marker, and the next
  // preflight holds the loop on it and says why. Thrown from here it would end the loop unjournaled.
  return deps.nextRow().then(
    (row) => row === null,
    () => false,
  );
}

/** What {@link decide} sees after a turn: the ledger's reading of the agent, the repository's state, and this iteration's counts. */
async function worldOf(
  deps: IterationDeps,
  turn: { limit: RateLimitVerdict | null; commitsMade: boolean; rounds: Rounds; descendantWork: boolean; steered: boolean },
): Promise<World> {
  const { ledger } = deps;
  const { replyRounds, errorRetries } = turn.rounds;
  return {
    mode: ledger.mode,
    working: ledger.isWorking(),
    unreportedExit: ledger.hasUnreportedExit(),
    commitsMade: turn.commitsMade,
    clean: await deps.git.isClean(),
    replyRounds,
    errorRetries,
    nextRowLost: await nextRowLost(deps, turn),
    limit: turn.limit,
    planDeclined: ledger.planDeclined,
    canProbe: deps.limitProbe !== null,
    descendantWork: turn.descendantWork,
    steered: turn.steered,
  };
}

type Next = { prompt: PromptBlock[] } | { outcome: IterationOutcome };

/**
 * An agent without a plan-exit request ends its plan turn by stopping: the plan is the one it proposed (agy
 * writes it to a feedback artifact and ends with a pointer to that file), or else the words of that turn
 * (opencode states it in its message). The loop declines no exit because none was asked, so it marks the plan as
 * handed over the way a declined exit does and {@link decide} approves it. Nothing is taken when the turn has no
 * plan or stopped for any reason other than finishing its turn.
 */
function adoptPlanSaid(deps: IterationDeps, end: TurnEnd): void {
  const { ledger } = deps;
  if (!deps.planEndsWithTurn || deps.planFollowUp === null) return;
  if (end.kind !== "stopped" || end.reason !== "end_turn") return;
  if (ledger.mode !== PLAN_MODE) return;
  const plan = ledger.proposedPlan ?? ledger.lastMessage();
  if (plan === "") return;
  ledger.proposedPlan = plan;
  ledger.planDeclined = true;
}

/**
 * Asks the fallback chain about a limit. A switch in place carries on with `continue` on the new model,
 * keeping the conversation; a yield ends the iteration for the next session. Null leaves the decision to
 * the wait path.
 */
async function consultChain(deps: IterationDeps, limit: RateLimitVerdict): Promise<Next | null> {
  try {
    const response = await deps.rotateOnLimit(limit, new Date(deps.clock.now()));
    if (response === null) return null;
    await deps.emit({ type: "rate_limited", wakeAt: response.wakeAt });
    if (response.kind === "yield") return { outcome: { kind: "yielded", reason: response.reason, viaChain: true } };
    await deps.emit({ type: "model_switched", from: response.from, to: response.to, why: "limit" });
    return { prompt: CONTINUE };
  } catch (error) {
    return { outcome: crashedIfChannelClosed(error) };
  }
}

/** Null when the session stays; `crashed` when the agent's channel died while it was being probed. */
async function probeUp(deps: IterationDeps): Promise<IterationOutcome | null> {
  try {
    const back = await deps.probePreferred(new Date(deps.clock.now()));
    if (back === null) return null;
    await deps.emit({ type: "model_switched", from: back.from, to: back.to, why: "limit_lifted" });
    return null;
  } catch (error) {
    return crashedIfChannelClosed(error);
  }
}

/** A dead channel while switching ends the iteration the way one that dies in a turn does; anything else is a bug and is raised. */
function crashedIfChannelClosed(error: unknown): IterationOutcome {
  if (error instanceof ChannelClosedError) return { kind: "crashed" };
  throw error;
}

/** The usage limit a turn hit: the ledger's rejected reading, or the limit its failure error names. */
function limitOf(deps: IterationDeps, end: TurnEnd): RateLimitVerdict | null {
  const reading = deps.ledger.rateLimitVerdict();
  if (reading || end.kind !== "failed") return reading;
  return deps.classifyError(end.error, new Date(deps.clock.now()));
}

type SteerRequest = { text: string; why?: string };

async function act(
  deps: IterationDeps,
  decision: Decision,
  headBefore: string,
  head: string,
  descendants: readonly TurnProcess[],
  steered: SteerRequest | null,
  recordFinishRetry: () => number,
  finishCheckRetries: number,
): Promise<Next> {
  switch (decision.do) {
    case "finish":
      return finishOrRemind(deps, headBefore, head, finishCheckRetries, recordFinishRetry);
    case "stall":
      return {
        outcome: {
          kind: "stalled",
          reason: "the agent kept stopping without a commit",
        },
      };
    case "halt":
      return { outcome: { kind: "halted", reason: decision.reason } };
    case "approve_plan":
      return approvePlan(deps);
    case "crash":
      return { outcome: { kind: "crashed" } };
    case "await_work":
      return deps.ledger.isWorking() || deps.ledger.hasUnreportedExit()
        ? awaitWork(deps)
        : awaitDescendantWork(deps, descendants);
    case "ask_reply":
      return textPrompt(
        await deps.askReply(decision.why, deps.ledger.lastMessage()),
      );
    case "steer":
      return deliverSteer(deps, steered ?? { text: "" });
    case "continue":
      return { prompt: CONTINUE };
    case "remind_next_row":
      await deps.emit({ type: "next_row_reminded" });
      return textPrompt(NEXT_ROW_REMINDER);
    case "wait_until":
      return waitForLimit(
        deps,
        decision.wakeAt.getTime() + deps.timing.limitMarginMs,
      );
    case "poll_limit":
      return waitForLimit(deps, deps.clock.now() + deps.timing.limitPollMs);
    case "retry":
      await deps.clock.sleep(decision.backoffMs);
      return { prompt: CONTINUE };
  }
}

/** Runs pre-finish invariants before completing the iteration, reminding the live session up to `finishCheckMaxRetries`. */
async function finishOrRemind(
  deps: IterationDeps,
  headBefore: string,
  head: string,
  finishCheckRetries: number,
  recordFinishRetry: () => number,
): Promise<Next> {
  if (!deps.checkFinish) return { outcome: { kind: "done", head } };
  const failures = await deps.checkFinish(headBefore, head);
  if (failures.length === 0) return { outcome: { kind: "done", head } };
  const checks = failures.map((failure) => failure.name);
  const findings = failures.map((failure) => `[${failure.name}]\n${failure.findings}`).join("\n\n");
  const maxRetries = deps.finishCheckMaxRetries ?? 2;
  if (finishCheckRetries >= maxRetries) {
    await deps.emit({ type: "finish_check_unresolved", checks, findings });
    return { outcome: { kind: "done", head } };
  }
  const attempt = recordFinishRetry();
  await deps.emit({ type: "finish_check_failed", checks, attempt, findings });
  return textPrompt(formatFinishFailurePrompt(failures));
}

/**
 * The loop declined the plan exit and the turn ended before any work: leave
 * plan mode ourselves and hand the agent its plan under the follow-up command.
 * A refused mode switch halts with the agent's own reason; the plan is not
 * sent into a session that is still read-only.
 */
async function approvePlan(deps: IterationDeps): Promise<Next> {
  const { ledger } = deps;
  const command = deps.planFollowUp ?? "";
  const plan = ledger.proposedPlan ?? "";
  try {
    await deps.agent.setMode(deps.bypassMode);
  } catch (error) {
    if (error instanceof RpcError) {
      const reason = `plan approval failed: ${error.message}`;
      return { outcome: { kind: "halted", reason } };
    }
    if (error instanceof ChannelClosedError) {
      return { outcome: { kind: "crashed" } };
    }
    throw error;
  }
  ledger.mode = deps.bypassMode;
  ledger.proposedPlan = null;
  ledger.planDeclined = false;
  await deps.emit({ type: "plan_approved", via: command });
  // A command that ended while the agent planned is reported here, not in a turn of its own.
  const finished = ledger.drainFinishedShells();
  const report = finished.length === 0 ? "" : `\n\n${describeFinished(finished)}`;
  return textPrompt(`${command}\n\n${PLAN_APPROVED_NOTICE}\n\n${plan}${report}`);
}

/**
 * Waits for a usage limit to lift. Sleeping to the agent's reset time wastes the wait when the login is
 * moved to another account minutes later.
 * With a probe it asks every `limitProbeMs` whether the account is usable and stops waiting at the
 * first yes; the reset time stays the upper bound, and a probe that cannot tell changes nothing but is
 * journaled once, so a broken probe does not pass for a long limit.
 */
async function waitForLimit(
  deps: IterationDeps,
  wakeAtMs: number,
): Promise<Next> {
  const wakeAt = new Date(wakeAtMs).toISOString();
  await deps.emit({ type: "rate_limited", wakeAt });
  const yielded = deps.yieldOnLimit(wakeAt);
  if (yielded !== null) return { outcome: { kind: "yielded", reason: yielded } };
  if (deps.limitProbe === null) {
    await deps.clock.sleep(Math.max(0, wakeAtMs - deps.clock.now()));
    return { prompt: CONTINUE };
  }
  await sleepUntilUsable(deps, deps.limitProbe, wakeAtMs);
  return { prompt: CONTINUE };
}

async function sleepUntilUsable(
  deps: IterationDeps,
  probe: LimitProbe,
  wakeAtMs: number,
): Promise<void> {
  let toldUnknown = false;
  for (;;) {
    const remaining = wakeAtMs - deps.clock.now();
    if (remaining <= 0) return;
    await deps.clock.sleep(Math.min(deps.timing.limitProbeMs, remaining));
    const reading = await probe.read();
    if (reading.kind === "usable") {
      await deps.emit({ type: "limit_cleared", early: wakeAtMs > deps.clock.now() });
      return;
    }
    // Once per wait: a probe that cannot tell would otherwise say so every minute, or never at all.
    if (reading.kind !== "unknown" || toldUnknown) continue;
    toldUnknown = true;
    await deps.emit({ type: "limit_probe_unknown", why: reading.why });
  }
}

/**
 * A shell past the background ceiling ends the session, whose reaper stops it, and the loop goes on: a
 * halt stopped all 3 such loops until a restart 35 s to 3 h 49 min later (2026-11-22..12-15), one after
 * its row had shipped (ragnarok-offline 251d7cb, a hung CDP probe). The 134 waits that ended on their own
 * all ended within 77 min. A stall, not a crash: a second in a row still halts the loop.
 */
const CEILING_STALL: IterationOutcome = { kind: "stalled", reason: "background work outlived its ceiling" };

/** The turn ended while work it started still runs: wait for that work, then tell the agent how it ended. */
async function awaitWork(deps: IterationDeps): Promise<Next> {
  const { ledger } = deps;
  await deps.emit({
    type: "awaiting_work",
    running: ledger.runningCommands(),
    // True when nothing runs and the wait is only to report an exit the agent has not heard.
    exitUnreported: ledger.hasUnreportedExit(),
  });
  await deps.probeShellExits?.();
  const outcome = await waitForShells(deps);
  if (typeof outcome === "object") {
    return deliverSteer(deps, outcome, ledger.releaseRunning(), ledger.drainFinishedShells());
  }
  if (outcome === "ceiling") {
    await deps.emit({
      type: "possibly_hung",
      running: ledger.runningCommands(),
    });
    return { outcome: CEILING_STALL };
  }
  return reportFinished(ledger.drainFinishedShells());
}

/**
 * Waits for descendant processes started during the turn to exit, for harnesses that do not report
 * background shells over ACP. Bounded by the same background ceiling as ledger-tracked shells.
 */
async function awaitDescendantWork(
  deps: IterationDeps,
  descendants: readonly TurnProcess[],
): Promise<Next> {
  const watched = new Set(descendants.map((entry) => entry.pid));
  await deps.emit({
    type: "awaiting_work",
    running: descendants.map((entry) => entry.command),
    exitUnreported: false,
  });
  const deadline = deps.clock.now() + deps.timing.backgroundCeilingMs;
  let stillRunning: readonly TurnProcess[] = descendants;
  for (;;) {
    const remaining = deadline - deps.clock.now();
    if (remaining <= 0) {
      await deps.emit({
        type: "possibly_hung",
        running: stillRunning.map((entry) => entry.command),
      });
      return { outcome: CEILING_STALL };
    }
    await deps.clock.sleep(Math.min(deps.timing.backgroundLivenessProbeMs, remaining));
    const steer = (await deps.pollSteer?.()) ?? null;
    if (steer !== null) return deliverSteer(deps, steer);
    stillRunning = (await deps.turnCensus.end()).filter((entry) => watched.has(entry.pid));
    if (stillRunning.length === 0) {
      return textPrompt("The background work you started has finished. Read its output and continue from there.");
    }
  }
}

/** Tells the agent how each background command it is waiting on ended; with none to tell, it simply continues. */
function reportFinished(finished: FinishedShell[]): Next {
  if (finished.length === 0) return { prompt: CONTINUE };
  return textPrompt(`${describeFinished(finished)}\nContinue from there.`);
}

/**
 * One line per finished background command, saying how it ended.
 *
 * @example describeFinished([{ command: "pnpm lint", exitCode: 0, via: null }])
 * // => "The background command `pnpm lint` exited with code 0."
 */
function describeFinished(finished: readonly FinishedShell[]): string {
  return finished
    .map((shell) => `The background command \`${shell.command}\` ${describeShellEnd(shell.exitCode, shell.via)}.`)
    .join("\n");
}

/**
 * Idle as soon as the ledger empties, the ceiling as its upper bound. Between
 * the two the probe is asked on every tick whether a shell the agent calls
 * running still has a process — an exit the agent never reported is the one
 * wait that would otherwise run the whole ceiling.
 */
async function waitForShells(
  deps: IterationDeps,
): Promise<"idle" | "ceiling" | SteerRequest> {
  const { ledger, clock, timing } = deps;
  const deadline = clock.now() + timing.backgroundCeilingMs;
  for (;;) {
    if (!ledger.isWorking()) return "idle";
    const remaining = deadline - clock.now();
    if (remaining <= 0) return "ceiling";
    await Promise.race([
      ledger.whenIdle(),
      clock.sleep(Math.min(timing.backgroundLivenessProbeMs, remaining)),
    ]);
    if (!ledger.isWorking()) return "idle";
    // A steer is the operator's way out of a wait that will not end (a lost exit): taken on each tick.
    const steer = (await deps.pollSteer?.()) ?? null;
    if (steer !== null) return steer;
    await deps.probeShellExits?.();
  }
}

/**
 * Sends the operator's redirect as the next prompt, journaled as a steer. During a turn the turn is
 * cancelled first. During a wait for background shells there is no turn, and the steer releases the shells
 * the loop waited on (`released`): the agent is told the loop no longer waits for them, and the turn census
 * still holds the loop for any that is a live process at the next turn's end.
 *
 * @example await deliverSteer(deps, { text: "run the unit tests instead", why: "tablet unplugged" }, [])
 */
async function deliverSteer(
  deps: IterationDeps,
  steer: SteerRequest,
  released: readonly string[] = [],
  finished: readonly FinishedShell[] = [],
): Promise<Next> {
  const finishedNotice = finished.length === 0 ? "" : `\n\n${describeFinished(finished)}`;
  if (released.length === 0) {
    await deps.emit({ type: "turn_steered", text: steer.text, why: steer.why ?? null });
    return textPrompt(`${steer.text}${finishedNotice}`);
  }
  await deps.emit({ type: "turn_steered", text: steer.text, why: steer.why ?? null, released: [...released] });
  const list = released.map((command) => `\`${command}\``).join(", ");
  return textPrompt(
    `${steer.text}\n\nThe loop no longer waits for ${list}: if it still runs, check it yourself before you rely on its result.${finishedNotice}`,
  );
}

/** A null code is a task that was killed: no exit code exists, so none is claimed. */
function describeShellEnd(
  exitCode: number | null,
  via: "liveness" | null,
): string {
  if (via === "liveness") {
    return "finished — its exit was never reported; read the shell's output for the result";
  }
  return exitCode === null
    ? "was killed before it reported an exit code"
    : `exited with code ${exitCode}`;
}

function textPrompt(text: string): Next {
  return { prompt: [{ type: "text", text }] };
}

const STEER_POLL_MS = 2_000;

async function runTurn(
  deps: IterationDeps,
  blocks: PromptBlock[],
): Promise<{ end: TurnEnd; steered: SteerRequest | null }> {
  deps.ledger.startTurn();
  // Written before the prompt, so a turn that never ends is still on the record, and the time between
  // `turn_ended` and the next `turn_started` is exactly the time the agent was not being asked anything.
  await deps.emit({ type: "turn_started" });
  // The silence clock starts with the turn, not with the last frame of an earlier one.
  deps.ledger.lastFrameAtMs = deps.clock.now();
  let abandon = (): void => {};
  const abandoned = new Promise<TurnEnd>((resolve) => {
    abandon = () => resolve({ kind: "crashed" });
  });
  let steered: SteerRequest | null = null;
  let pollingSteer = false;
  const watchSilence = silenceWatcher(deps, abandon, () => steered !== null);
  const stopWatching = deps.clock.every(deps.timing.watchEveryMs, watchSilence);
  const stopSteerWatch = deps.pollSteer === undefined
    ? (): void => {}
    : deps.clock.every(STEER_POLL_MS, () => {
        if (pollingSteer || steered !== null) return;
        pollingSteer = true;
        void deps.pollSteer?.().then((found) => {
          pollingSteer = false;
          if (found !== null && steered === null) {
            steered = found;
            deps.agent.cancel();
          }
        }, () => {
          pollingSteer = false;
        });
      });
  try {
    const end = await Promise.race([promptEnd(deps, blocks), abandoned]);
    return { end, steered };
  } finally {
    stopSteerWatch();
    stopWatching();
  }
}

/** How the agent itself ended the turn: its stop reason, its error, or a channel that closed under it. */
async function promptEnd(
  deps: IterationDeps,
  blocks: PromptBlock[],
): Promise<TurnEnd> {
  try {
    return { kind: "stopped", reason: await deps.agent.prompt(blocks) };
  } catch (error) {
    if (error instanceof RpcError) {
      return {
        kind: "failed",
        error: { message: error.message, data: error.data },
      };
    }
    if (error instanceof ChannelClosedError) return { kind: "crashed" };
    throw error;
  }
}

/**
 * Reports total silence to the orchestrator once per silent stretch, and
 * cancels only after silence nothing legitimate produces: Claude Code bounds a
 * foreground command with its Bash timeout and moves longer work to a
 * background task, so a working agent keeps producing frames.
 *
 * The cancel is sent once. A turn still open at the next tick is given up
 * through `abandon`, which ends it as crashed so that the next iteration opens
 * a fresh session. A live agent answers a cancel within a second, even with a
 * shell running (measured 2026-12-03: opencode 2.0.10 in 0.16s,
 * claude-agent-acp in 0.61s, devin in 0.01s), so a tick of silence after it is
 * a dead session. Once (2026-12-01) opencode sent nothing for 5.5 hours and
 * ignored a cancel a minute for 2.5 of them while its process stayed alive, so
 * no channel ever closed to end the turn.
 */
function silenceWatcher(deps: IterationDeps, abandon: () => void, isSteered: () => boolean): () => void {
  const { ledger, clock, timing } = deps;
  let reportedFor = -1;
  let cancelled = false;
  return () => {
    if (cancelled || isSteered()) return abandon();
    if (ledger.isAwaitingAnswer()) return;
    const silentMs = clock.now() - ledger.lastFrameAtMs;
    if (silentMs >= timing.cancelAfterSilenceMs) {
      cancelled = true;
      void deps.emit({ type: "hung_cancelled", silentMs });
      return deps.agent.cancel();
    }
    const foreground = ledger.runningForegroundCommands();
    const threshold = foreground.length > 0 ? (timing.possiblyHungCommandAfterMs ?? timing.possiblyHungAfterMs) : timing.possiblyHungAfterMs;
    if (silentMs < threshold || reportedFor === ledger.lastFrameAtMs) return;
    reportedFor = ledger.lastFrameAtMs;
    void deps.emit({
      type: "possibly_hung",
      silentMs,
      running: [...ledger.runningCommands(), ...foreground],
    });
  };
}

function describeEnd(end: TurnEnd): string {
  if (end.kind === "stopped") return end.reason;
  return end.kind === "failed" ? `error: ${end.error.message}` : "crashed";
}
