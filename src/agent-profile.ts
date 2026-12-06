import type { AgentDialect } from "./agent-dialect.ts";
import type { IterationTiming } from "./iteration-timing.ts";
import type { AgentError, RateLimitVerdict } from "./rate-limit.ts";

/** The permission options an agent offers when it asks to leave plan mode. */
export type ExitPlanOptions = {
  /** Leaves plan mode into the mode that asks for nothing further. */
  bypassOptionId: string;
  /** Refuses the exit; null when the agent has no such option and the request is cancelled instead. */
  declineOptionId: string | null;
};

/**
 * Everything the loop needs to know about one agent that is not the same for
 * every agent: how to start it, what its modes and plan-exit options are
 * called, how its wire frames and limit errors read, and how long its silence
 * means something. The loop itself reads only this.
 */
export interface AgentProfile {
  readonly name: string;
  /** The executable started when `--agent-command` names none, resolved from PATH. */
  readonly defaultCommand: string;
  readonly launchArgs: readonly string[];
  /**
   * Whether the agent's own question tool reaches nobody (opencode dismisses it under ACP), so the loop hosts
   * an `ask_orchestrator` tool for the session instead.
   */
  readonly questionsByTool: boolean;
  /**
   * The variables the agent is started with on top of the environment the loop inherited (the loop's own
   * choices, never the operator's repository). `inherited` is passed so an operator's own value is kept.
   */
  launchEnv(inherited: Readonly<Record<string, string | undefined>>): Record<string, string>;
  /** The mode that runs without asking: where an approved plan is carried out. */
  readonly bypassMode: string;
  /** The plan-exit options the agent offers; null when it has no plan-exit request and its plan turn ends the turn instead. */
  readonly exitPlan: ExitPlanOptions | null;
  readonly timing: IterationTiming;
  /**
   * Whether the agent runs on the Claude accounts a limit probe reads. A probe that says a Claude account
   * is usable says nothing about another agent's limit, so only this agent's waits may end by it.
   */
  readonly usesClaudeAccounts: boolean;
  /**
   * Whether shells the agent itself moved to the background are verified
   * against the kernel process table while the loop waits for them: devin's
   * terminal_exit has been lost in the foreground→background transition, so
   * the loop proves an exit itself. Claude's exits come from its output file
   * instead.
   */
  readonly probesShellLiveness: boolean;
  /** Long-lived helper processes the harness itself spawns under its tree that never count as pending user work. */
  readonly ignoreTurnProcess?: RegExp;
  /** One dialect per session: it may join facts that arrive in several frames. */
  createDialect(): AgentDialect;
  /** A prompt error that is a usage limit, or null when it is some other failure. */
  classifyError(error: AgentError, now: Date): RateLimitVerdict | null;
}
