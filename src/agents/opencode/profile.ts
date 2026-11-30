import type { AgentProfile } from "../../agent-profile.ts";
import { OpencodeDialect } from "./dialect.ts";
import { classifyOpencodeError } from "./limit-text.ts";
import { denyingQuestions } from "./inline-config.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * `opencode acp`, as measured on 2.0.10. Its modes are `build` (runs tools
 * under the configured permissions, asking through `session/request_permission`)
 * and `plan` (read-only). It has no plan-exit request, so `exitPlan` is null:
 * the end of a plan turn is the plan. It has no background shells, so nothing
 * is probed for liveness. The timings are the other agents' and have not been
 * measured on opencode.
 */
export const OPENCODE_PROFILE: AgentProfile = {
  name: "opencode",
  defaultCommand: "opencode",
  launchArgs: ["acp"],
  questionsByTool: true,
  launchEnv: (inherited) => ({ OPENCODE_CONFIG_CONTENT: denyingQuestions(inherited["OPENCODE_CONFIG_CONTENT"]) }),
  bypassMode: "build",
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
  createDialect: () => new OpencodeDialect(),
  classifyError: classifyOpencodeError,
};
