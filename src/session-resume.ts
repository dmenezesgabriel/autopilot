import type { LoopEvent } from "./event-registry.ts";
import type { JournalEvent, OpenIteration } from "./journal-summary.ts";

/**
 * A session a killed loop left in the middle of a row, which the next loop may reopen with its whole
 * conversation instead of starting the row over: its plan, what it verified and where it stood are
 * otherwise lost, though its edits are still on disk.
 */
export type Resumable = {
  sessionId: string;
  /** The harness it ran on; only the same harness can reopen it. */
  agent: string;
  row: string;
  /** HEAD when its iteration started, so a commit it made before it was killed still counts. */
  head: string;
  /** The mode it was in when the loop died; null when it never left the one it started in. */
  mode: string | null;
  /** How many times it was reopened already. */
  resumes: number;
};

/** A session reopened this often and killed again is started fresh: something in it may be what kills the loop. */
export const MAX_RESUMES = 2;

/**
 * Sent instead of the opening prompt, which the reopened session already has. The turn that ran when the
 * loop died may or may not have done what it set out to do, so the agent checks before it repeats.
 */
export const CONTINUE_PROMPT =
  "The autopilot loop restarted while your last turn was running, and this session was reopened. Continue the same task where you left off. " +
  "A command or other action that turn started may have finished or may not have; any background command it started is no longer running. " +
  "Before you repeat one that changes state, check whether it already took effect; if you cannot tell, say so instead of repeating it.";

/**
 * The session of the iteration a killed loop left open, or null when it had none yet or the journal
 * predates what a resume needs.
 *
 * @example
 * resumableOf(summarizeJournal(events).open, events); // { sessionId: "s1", agent: "claude", row: "R-1", ... } or null
 */
export function resumableOf(open: OpenIteration | null, events: readonly JournalEvent[]): Resumable | null {
  if (open === null || open.sessionId === null || open.ranOn === null || open.head === "") return null;
  const { sessionId } = open;
  const resumes = events.filter((event) => event.type === "session_resumed" && event["sessionId"] === sessionId).length;
  return { sessionId, agent: open.ranOn.agent, row: open.row, head: open.head, mode: open.mode, resumes };
}

/**
 * Why the next session must not reopen `resumable`, or null when it should. It reopens only the same row
 * on the same harness, and not past {@link MAX_RESUMES}.
 *
 * @example
 * whyNotResume(resumable, "R-1", "claude"); // null
 * whyNotResume(resumable, "R-2", "claude"); // "the next row is R-2, not R-1"
 */
export function whyNotResume(resumable: Resumable, row: string, agent: string): string | null {
  if (resumable.row !== row) return `the next row is ${row}, not ${resumable.row}`;
  if (resumable.agent !== agent) return `the next session runs on ${agent}, not ${resumable.agent}`;
  if (resumable.resumes >= MAX_RESUMES) return `it was reopened ${resumable.resumes} times already`;
  return null;
}

/**
 * The session the next one reopens: `resumable` when {@link whyNotResume} finds no reason against it, else
 * null, with the reason journaled so a fresh start on an interrupted row is never unexplained.
 */
export async function resumeToUse(
  resumable: Resumable | null,
  row: string,
  agent: string,
  emit: (event: LoopEvent) => Promise<void>,
): Promise<Resumable | null> {
  if (resumable === null) return null;
  const why = whyNotResume(resumable, row, agent);
  if (why === null) return resumable;
  await emit({ type: "session_resume_skipped", sessionId: resumable.sessionId, why });
  return null;
}
