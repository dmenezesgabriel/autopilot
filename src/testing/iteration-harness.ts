import type { LoopEvent } from "../event-registry.ts";
import type { ReplyReason, StopReason } from "../decide.ts";
import { ActivityLedger } from "../activity-ledger.ts";
import { CLAUDE_PROFILE } from "../agents/claude/profile.ts";
import type { IterationDeps } from "../iteration.ts";
import type { IterationTiming } from "../iteration-timing.ts";

import { FakeAgentSession, FakeGit } from "./fake-agent-session.ts";
import { CallRecorder } from "./call-recorder.ts";
import { FakeClock } from "./fake-mailbox.ts";
import { FakeTurnCensus } from "./fake-turn-census.ts";

export const TIMING: IterationTiming = {
  possiblyHungAfterMs: 45 * 60_000,
  cancelAfterSilenceMs: 3 * 60 * 60_000,
  backgroundCeilingMs: 3 * 60 * 60_000,
  backgroundLivenessProbeMs: 60_000,
  limitPollMs: 30 * 60_000,
  limitProbeMs: 60_000,
  limitMarginMs: 60_000,
  watchEveryMs: 60_000,
};

/** An iteration's dependencies wired to fakes, with the fakes themselves for a test to script and inspect. */
export type Built = Parts & {
  deps: IterationDeps;
  agent: FakeAgentSession;
  askReply: CallRecorder<[ReplyReason, string], Promise<string>>;
};

export function build(turnsFor: (parts: Parts) => Array<() => StopReason | Promise<StopReason>>): Built {
  const ledger = new ActivityLedger();
  const clock = new FakeClock();
  const git = new FakeGit();
  const events: LoopEvent[] = [];
  const census = new FakeTurnCensus();
  const parts: Parts = { ledger, clock, git, events, census };
  const agent = new FakeAgentSession(turnsFor(parts));
  const askReply = CallRecorder.resolving<[ReplyReason, string], string>(
    "Use the existing helper.",
  );
  const deps: IterationDeps = {
    agent,
    ledger,
    git,
    clock,
    askReply: askReply.fn,
    emit: async (event) => {
      events.push(event);
    },
    openingPrompt: [{ type: "text", text: "run the task" }],
    newOrders: async () => null,
    planFollowUp: null,
    planEndsWithTurn: false,
    timing: TIMING,
    bypassMode: CLAUDE_PROFILE.bypassMode,
    classifyError: CLAUDE_PROFILE.classifyError,
    limitProbe: null,
    probeShellExits: null,
    yieldOnLimit: () => null,
    rotateOnLimit: async () => null,
    probePreferred: async () => null,
    turnCensus: census,
  };
  return { deps, agent, ...parts, askReply };
}

export type Parts = {
  ledger: ActivityLedger;
  clock: FakeClock;
  git: FakeGit;
  events: LoopEvent[];
  census: FakeTurnCensus;
};

/** The agent leaves plan mode and commits, as the happy path does. */
export const commitsInBypass =
  ({ ledger, git }: Parts, sha = "bbb222"): (() => StopReason) =>
  () => {
    ledger.apply({ type: "mode_changed", mode: "bypass" });
    git.headSha = sha;
    return "end_turn";
  };
