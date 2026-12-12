import type { LoopEvent } from "./event-registry.ts";
import { resolve } from "node:path";
import type { GitCli } from "./git-probe.ts";
import type { Mailbox } from "./mailbox.ts";
import type { RotationState } from "./rotation.ts";
import type { RunDir } from "./run-dir.ts";
import type { Workflow } from "./workflow.ts";
import type { WorkflowEngine } from "./workflow-engine.ts";
import { messageOf } from "./error-message.ts";
import { readNextRow, type BacklogPorts } from "./backlog-source.ts";
import { captureFirstLine } from "./command-runner.ts";
import { readTextIfPresent } from "./optional-file.ts";

/** Everything one loop run shares: the repository, its workflow as last read, and the ways to journal and ask. */
export type LoopContext = {
  repoRoot: string;
  workflowPath: string;
  /** True when a flag named the workflow file, so a missing file is an error instead of the defaults. */
  workflowRequired: boolean;
  /** Re-read at the start of each iteration, so an edit to the file takes effect without a restart. */
  workflow: Workflow;
  engine: WorkflowEngine;
  /** Flags outrank the workflow. */
  flags: { prompt: string | null; planFollowUp: string | null };
  /** `--agent-command` names the executable of the harness the loop started on; any other harness uses the workflow's `command`, else its own. */
  commandOverride: { agent: string; command: string } | null;
  runDir: RunDir;
  git: GitCli;
  mailbox: Mailbox;
  emit(event: LoopEvent): Promise<void>;
  /** Registers an active-session teardown callback so SIGTERM/SIGINT stops and reaps the live session cleanly. */
  setActiveCleanup?(fn: (() => Promise<void>) | null): void;
};

const BACKLOG_PORTS: BacklogPorts = {
  readText: readTextIfPresent,
  firstLine: captureFirstLine,
};

/**
 * The next row the workflow's backlog names right now, or null when none: read before an iteration
 * starts and again when one would finish, so both readings agree on what "next" means.
 *
 * @example await nextRowOf(context) // => "SL-083"
 */
export function nextRowOf(context: LoopContext): Promise<string | null> {
  return readNextRow(context.workflow.backlog, context.repoRoot, BACKLOG_PORTS);
}

export function promptFileOf(context: LoopContext): string {
  return context.flags.prompt ?? resolve(context.repoRoot, context.workflow.prompt);
}

export function planFollowUpOf(context: LoopContext): string | null {
  return context.flags.planFollowUp ?? context.workflow.planFollowUp;
}

/**
 * The rotation state, or the empty one when `rotation.json` does not read: a corrupt file is journaled
 * and no choice counts as marked, as a corrupt `choice.json` keeps the current choice.
 */
export async function rotationStateOf(context: LoopContext): Promise<RotationState> {
  try {
    return await context.runDir.readRotation();
  } catch (error) {
    const reason = messageOf(error);
    await context.emit({ type: "agent_choice_invalid", error: reason });
    return { limited: {} };
  }
}
