import type { AgentProfile } from "../../agent-profile.ts";
import type { RateLimitVerdict } from "../../rate-limit.ts";
import { AgyDialect } from "./dialect.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * `agy acp` (Antigravity CLI), as measured on 1.5.25; 1.4.5 has no ACP server. Its modes are `default` (asks
 * before commands per the user's permission settings, through `session/request_permission`, which the loop
 * allows once), `accept-edits` and `plan`; nothing offered over ACP runs without asking, so `default` is where an
 * approved plan is carried out. It has no plan-exit request, so `exitPlan` is null: the plan turn ends the turn.
 * It holds its turn open while a command it backgrounded runs, so no shell is left to probe. The timings are
 * the other agents' and have not been measured on agy.
 */
export const AGY_PROFILE: AgentProfile = {
  name: "agy",
  defaultCommand: "agy",
  launchArgs: ["acp"],
  launchEnv: () => ({}),
  questionsByTool: false,
  bypassMode: "default",
  exitPlan: null,
  timing: {
    possiblyHungAfterMs: 45 * MINUTE,
    cancelAfterSilenceMs: 3 * HOUR,
    backgroundCeilingMs: 3 * HOUR,
    limitPollMs: 30 * MINUTE,
    limitProbeMs: MINUTE,
    limitMarginMs: MINUTE,
    watchEveryMs: MINUTE,
    backgroundLivenessProbeMs: MINUTE,
  },
  usesClaudeAccounts: false,
  probesShellLiveness: false,
  createDialect: () => new AgyDialect(),
  classifyError: unmeasuredLimit,
};

/**
 * No limit error from `agy acp` has been seen yet, so none is read as one: an unread error keeps the loop's own
 * path (retries with backoff, then a halt that journals the message). agy's own client matches limits with a
 * loose pattern over the text; copying it would guess at a wire nobody has seen. Read the first real one from a
 * journal, then classify it here.
 */
function unmeasuredLimit(): RateLimitVerdict | null {
  return null;
}
