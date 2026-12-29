/** One journaled event: its registered `type` and the fields that type names. */
export type LoopEvent = { type: string; [detail: string]: unknown };

/**
 * Every event the loop journals, with the fields a workflow can match on and what the event means. One
 * declaration: `autopilot events` prints it, a workflow naming an event outside it is refused, and a test
 * fails when the code emits a type that is not listed here.
 */
export type EventKind =
  /** The agent or the loop needs a decision from outside; the orchestrator's job. */
  | "decision"
  /** Something finished or began; worth a report, never a decision. */
  | "progress"
  /** Something went wrong or is about to; worth telling a person. */
  | "alert"
  /** The loop's own bookkeeping; read in the journal, not woken for. */
  | "telemetry";

type EventSpecBase = {
  /** The journal fields a `when:` can read, beside `type` and `at`. */
  readonly fields: readonly string[];
  readonly means: string;
  /**
   * What an orchestrator does when this event wakes it. Required, in a test, of every event that wakes it by
   * default: `autopilot guide` prints it, so the runbook cannot drift from the events the loop emits.
   */
  readonly act?: string;
  /**
   * What the event closes: an iteration (with its outcome) or the loop (with how it ended). Every reader of
   * the journal takes this from here, so `status`, `report` and the restart count cannot each keep a list
   * of their own and miss an event the others know.
   */
  readonly ends?: { readonly iteration: string } | { readonly loop: string };
};

/**
 * Whether a watching orchestrator is woken for the event unless the workflow's `wake:` says otherwise. A
 * decision always wakes; an alert must say, so a new one cannot be left out by omission; a progress or
 * telemetry event wakes only where it says so.
 */
export type EventSpec = EventSpecBase &
  (
    | { readonly kind: "alert"; readonly wake: boolean }
    | { readonly kind: Exclude<EventKind, "alert">; readonly wake?: boolean }
  );

export const EVENTS = {
  loop_started: { kind: "progress", fields: ["repoRoot", "pid", "agent", "model", "effort", "planFollowUp"], means: "A loop process began" },
  loop_halted: { act: "Escalate to the user with `reason`; do not restart the loop without looking at why it stopped.", kind: "alert", wake: true, ends: { loop: "halted" }, fields: ["reason"], means: "The loop ended on its own: weekly limit with no probe, refusal, repeated stalls or crashes, session setup failure" },
  loop_signalled: { kind: "telemetry", ends: { loop: "signalled" }, fields: ["signal"], means: "SIGTERM, SIGINT or SIGHUP ended the loop (a service stop or a shutdown)" },
  backlog_exhausted: { act: "No row carries the next marker. Read the backlog first: if open rows remain, a commit dropped the marker, so move it onto the next open row in a commit and start the loop again; only when no row is left, tell the user and end your goal.", kind: "progress", wake: true, ends: { loop: "exhausted" }, fields: [], means: "No backlog row carries the marker" },
  stop: { kind: "progress", ends: { loop: "stopped" }, fields: [], means: "`autopilot stop` was run and the loop is leaving" },
  iteration_started: { kind: "progress", fields: ["row", "head"], means: "A fresh session begins on the next row" },
  iteration_done: { kind: "progress", ends: { iteration: "done" }, fields: ["head"], means: "A session ended with a new commit and a clean tree" },
  iteration_stalled: { act: "Run `autopilot status` and `autopilot tail` to inspect what happened; repeated stalls halt the loop, so tell the user when the cause is not clear.", kind: "alert", wake: true, ends: { iteration: "stalled" }, fields: ["reason"], means: "The agent kept stopping without a commit, or background work outlived its ceiling" },
  iteration_halted: { act: "Read the event's fields and run `autopilot tail`; tell the user why before anything restarts.", kind: "alert", wake: true, ends: { iteration: "halted" }, fields: ["reason"], means: "An iteration ended by a halt (limit, refusal, setup failure)" },
  iteration_crashed: { act: "Run `autopilot tail` to inspect the failure; the loop opens a fresh session itself, so tell the user if it repeats.", kind: "alert", wake: true, ends: { iteration: "crashed" }, fields: [], means: "The agent's channel closed, or its turn was still open a minute after the loop cancelled it" },
  iteration_yielded: { kind: "progress", ends: { iteration: "yielded" }, fields: ["reason", "viaChain"], means: "The iteration ended on purpose, leaving its work in the tree for the next session: a workflow handler ended it, or the fallback chain did (viaChain), which does not count as a lack of progress" },
  iteration_interrupted: { kind: "alert", wake: false, ends: { iteration: "interrupted" }, fields: ["n", "row", "sessionId", "pending", "running"], means: "A previous loop process died mid-iteration" },
  order_closed: { kind: "progress", fields: ["id", "commit"], means: "A commit of the iteration carried `Order-Done: <id>`, so that order closed and later sessions no longer get it; `autopilot order <text>` opens a new one if the commit fell short" },
  orders_given: { kind: "telemetry", fields: ["ids"], means: "Orders opened while a session ran were added to the next prompt the loop sent it" },
  order_trailer_unknown: { kind: "alert", wake: false, fields: ["id", "commit"], means: "A commit of the iteration carried `Order-Done: <id>` for an order that was never opened, so nothing closed; `autopilot orders` lists the real numbers" },
  orders_unreadable: { act: "Read `error`: it names the file under the run directory's `orders/` that does not read; fix or remove it, then `autopilot orders` lists them again.", kind: "alert", wake: true, fields: ["error"], means: "The loop could not read the orders or the iteration's `Order-Done` trailers; the session ran without orders, or none was closed" },
  session_started: { kind: "telemetry", fields: ["sessionId", "agent", "model", "effort"], means: "An agent session opened" },
  mode_changed: { kind: "telemetry", fields: ["mode"], means: "The agent changed mode" },
  plan_ready: { kind: "telemetry", fields: ["plan"], means: "The agent proposed a plan" },
  plan_approved: { kind: "telemetry", fields: ["via"], means: "The loop approved the plan under the follow-up command" },
  turn_started: { kind: "telemetry", fields: [], means: "The agent was sent a prompt and its turn began; with `turn_ended` it bounds the time the agent spends in a turn, and what lies between turns is waiting" },
  turn_ended: { kind: "telemetry", fields: ["end", "decision"], means: "A prompt turn ended and the loop chose its next step" },
  turn_steered: { kind: "telemetry", fields: ["text", "why", "released"], means: "The operator sent a redirect in the same session: a running turn is cancelled first; during a wait for background shells, the shells waited on (released) are no longer awaited" },
  next_row_reminded: { kind: "telemetry", fields: [], means: "The iteration's commits left the backlog naming no next row, and the agent was reminded once to move the marker or say the backlog is finished" },
  finish_check_failed: { kind: "telemetry", fields: ["checks", "attempt", "findings"], means: "A finish check exited 1 before the iteration completed; the agent was reminded to fix it in the same session" },
  finish_check_unresolved: { act: "Read `checks` and `findings`: the agent exhausted its in-session finish-check retries without clearing them. Judge whether to file a follow-up `autopilot order` or adjust the check.", kind: "decision", fields: ["checks", "findings"], means: "Finish checks still failed after the retry limit; the iteration finished and waits for judgment" },
  finish_check_error: { act: "Read `check` and `error` and fix the finish check command or workflow; the iteration finished without crashing.", kind: "alert", wake: true, fields: ["check", "error"], means: "A finish check failed to run (exit >= 2, missing binary, or timed out)" },
  session_guard_restored: { kind: "telemetry", fields: ["guard", "phase"], means: "A session guard restored external host or device state after a session ended (or at startup after a crash)" },
  session_guard_drifted: { act: "Read `guard` and `findings`: host or device state changed during the session and did not match its baseline after restore. Inspect and repair the environment before relying on it.", kind: "alert", wake: true, fields: ["guard", "phase", "findings"], means: "A session guard's verify check exited 1: external state drifted from its pre-session baseline" },
  session_guard_error: { act: "Read `guard`, `phase`, and `error` and fix the guard command in autopilot.yaml; the loop goes on.", kind: "alert", wake: true, fields: ["guard", "phase", "error"], means: "A session guard's capture, restore, or verify command failed or timed out" },
  awaiting_work: { kind: "telemetry", fields: ["running", "exitUnreported"], means: "The turn ended while a background command still runs" },
  needs_answer: { act: "`autopilot answer <id> --why \"<evidence>\" \"<label>\" ...`, one label per question; a label that is not an offered option is sent as the question's own \"Other\" text. The reason in --why is journaled. Escalate to the user what only they can decide: money, credentials, destructive actions.", kind: "decision", fields: ["id", "questions"], means: "The agent asked a multiple-choice question and waits" },
  needs_answer_overdue: { act: "Escalate to the user. Run `autopilot pause --why \"<reason>\"` if waiting on a human or device so the 60-minute default (`answer_defaulted`) stays frozen until `autopilot resume` (unless `answers.on_timeout: wait` is set).", kind: "alert", wake: true, fields: ["id", "waitedMs"], means: "A question waited ten minutes" },
  answer_received: { kind: "telemetry", fields: ["id", "answer", "why"], means: "A question was answered" },
  answer_defaulted: { kind: "alert", wake: false, fields: ["id"], means: "A question was answered with its default after an hour" },
  needs_reply: { act: "`autopilot reply <id> --why \"<reason>\" \"<text>\"`: tell the agent what to do next (run `autopilot tail` if you need its recent context). If waiting on a human or external blocker, run `autopilot pause --why \"<reason>\"` instead of telling the worker to wait, so the timeout stays frozen until `autopilot resume`.", kind: "decision", fields: ["id", "why", "lastMessage"], means: "The agent stopped in plan mode, or in bypass with no commit or a dirty tree" },
  reply_received: { kind: "telemetry", fields: ["id", "answer", "why"], means: "A reply was given" },
  reply_defaulted: { kind: "alert", wake: false, fields: ["id", "why"], means: "A reply was sent as the fixed nudge after ten minutes" },
  possibly_hung: { act: "Run `autopilot tail` to see what the worker is doing; use `autopilot steer` to redirect a stuck turn in the same session, or `autopilot stop` to end after it. The loop cancels the turn itself after three hours of silence.", kind: "alert", wake: true, fields: ["silentMs", "running"], means: "No frame for 45 minutes, or a background command beyond its ceiling" },
  hung_cancelled: { act: "Run `autopilot tail` and tell the user what the agent was doing; the loop goes on by itself, and gives the session up as crashed if the turn is still open a minute later.", kind: "alert", wake: true, fields: ["silentMs"], means: "The turn was cancelled after three hours of silence" },
  permission_requested: { kind: "alert", wake: false, fields: ["tool", "chose"], means: "The permission mode still asked about a tool; the loop allowed it once" },
  exit_plan_bypass_missing: { act: "Escalate to the user with the option ids in `offered`; the iteration halts.", kind: "alert", wake: true, fields: ["offered"], means: "Leaving plan mode did not offer bypass" },
  exit_plan_reject_missing: { act: "Escalate to the user with the option ids in `offered`; the iteration halts.", kind: "alert", wake: true, fields: ["offered"], means: "Declining the plan exit was not offered" },
  background_started: { kind: "telemetry", fields: ["shellId", "command"], means: "The agent started a background command" },
  background_exited: { kind: "telemetry", fields: ["shellId", "exitCode", "via"], means: "A background command ended (a null code is a killed task; via liveness means the kernel proved the exit the agent never reported)" },
  background_watch_error: { act: "Look at the output file the error names; never edit it by hand, the loop trusts its last line.", kind: "alert", wake: true, fields: ["shellId", "error"], means: "The loop could not read a background command's output file" },
  rate_limit_rejected: { kind: "telemetry", fields: ["limitType", "resetsAt"], means: "The agent reported a rejected usage limit" },
  rate_limited: { kind: "alert", wake: false, fields: ["wakeAt"], means: "A usage limit hit: the loop waits it out, or the session moves to another model in place (a `model_switched` follows), or the iteration yields" },
  model_switched: { kind: "telemetry", fields: ["from", "to", "why"], means: "The session moved to another choice of its harness without ending: why `limit` is the previous one hitting a usage limit, `limit_lifted` a preferred one's mark expiring" },
  model_switch_failed: { act: "Check the model named in `error` against what the harness offers and fix `limits.fallback.chain` in the workflow; the iteration goes on or yields by itself, and the refused model is tried again after `retry_after_minutes`.", kind: "alert", wake: true, fields: ["to", "error"], means: "The agent refused a chain element: a running session stays where it is, and a starting one yields so the next runs on another element" },
  limit_cleared: { kind: "progress", fields: ["early"], means: "The probe saw the account usable again" },
  limit_probe_unknown: { kind: "alert", wake: false, fields: ["why"], means: "The limit probe could not tell whether the account is usable (`why` says what it saw), so this wait runs to the agent's reset time; said once per wait" },
  preflight_wait: { kind: "telemetry", fields: ["reason"], means: "A new session is held back: a busy host or a leftover process" },
  preflight_stuck: { act: "Read `reason`: end the processes it names, fix the backlog source, or free the host. The loop starts the next session by itself once the cause is gone.", kind: "alert", wake: true, fields: ["reason", "minutes"], means: "One cause has held a new session back for `minutes` minutes; said once per cause" },
  turn_processes: { kind: "telemetry", fields: ["processes"], means: "The session's processes alive when a turn ended, each with `ppid`, `startedThisTurn`, `startedThisSession` and `descendant`: tells a job the agent left running from a helper or reparented daemon" },
  session_leftovers_stopped: { kind: "alert", wake: false, fields: ["processes", "killed"], means: "A finished session left processes running; the loop ended them after a grace (`processes`), SIGKILL for those that outlived SIGTERM (`killed`)" },
  agent_choice_changed: { kind: "telemetry", fields: ["from", "to"], means: "The next session uses a new agent, model or effort" },
  agent_choice_invalid: { act: "Fix it with `autopilot use <harness> [--model <id>] [--effort <value>]` or `autopilot use --reset`.", kind: "alert", wake: true, fields: ["error"], means: "choice.json could not be read; the current choice stays" },
  agent_signal: { kind: "telemetry", fields: ["method", "params", "cause"], means: "A vendor notification nobody has read yet" },
  workflow_applied: { kind: "telemetry", fields: ["event", "handler", "actions"], means: "A workflow handler ran its actions for an event" },
  workflow_error: { act: "Read `handler` and `action` in the event and fix the workflow file; the loop reads it again at the next iteration.", kind: "alert", wake: true, fields: ["event", "handler", "action", "error"], means: "A workflow action failed; the loop goes on" },
  workflow_check_failed: { act: "Judge each finding in `findings` (and the report it names) yourself against the row's PRD, the backlog and your earlier answers; turn only the ones you reproduced into work for the agent, a reopened row or a rule, and drop the rest. Never forward them unread.", kind: "decision", fields: ["event", "handler", "findings"], means: "A workflow `check` exited 1: its findings, which may be wrong, wait for a judgment; the loop goes on" },
  workflow_invalid: { act: "Fix the workflow file named in `error`.", kind: "alert", wake: true, fields: ["error"], means: "The workflow file could not be read at an iteration start; the previous one stays" },
} as const satisfies Record<string, EventSpec>;

export type EventName = keyof typeof EVENTS;

export const EVENT_NAMES = Object.keys(EVENTS) as EventName[];

export function isEventName(name: string): name is EventName {
  return Object.hasOwn(EVENTS, name);
}

/** One relative adjustment to a wake event list. */
export type WakeModifier = { readonly op: "+" | "-"; readonly event: EventName };

/** Parsed `wake:` or `--types` specification: either a full replacement or relative modifiers. */
export type WakeSpec =
  | { readonly kind: "replace"; readonly events: EventName[] }
  | { readonly kind: "modify"; readonly modifiers: WakeModifier[] };

/**
 * Parses and validates wake entries against {@link EVENT_NAMES}.
 * Accepts either a replacement list (`a`, `b`) or relative modifiers (`+a`, `-b`), rejecting mixed lists,
 * blank entries, and unknown event names with one shared error format.
 */
export function parseWakeEntries(entries: readonly string[], where: string): WakeSpec {
  const parts = entries.map((entry) => entry.trim());
  const isModifier = (part: string): boolean => part.startsWith("+") || part.startsWith("-");
  const hasModifier = parts.some(isModifier);
  const hasPlain = parts.some((part) => !isModifier(part));
  if (hasModifier && hasPlain) {
    throw new Error(`${where}: cannot mix +event/-event modifiers with a replacement list`);
  }
  const names = parts.map((part) => (hasModifier ? part.slice(1) : part));
  const unknown = names.filter((name) => !isEventName(name));
  if (unknown.length > 0) {
    const quoted = unknown.map((name) => JSON.stringify(name)).join(", ");
    throw new Error(`${where}: unknown event ${quoted} (${EVENT_NAMES.length} known; see \`autopilot events\`)`);
  }
  if (!hasModifier) return { kind: "replace", events: names as EventName[] };
  return {
    kind: "modify",
    modifiers: parts.map((part) => ({
      op: part.startsWith("+") ? "+" : "-",
      event: part.slice(1) as EventName,
    })),
  };
}

/** Applies a parsed {@link WakeSpec} on top of `base` (preserving order and deduplicating modifiers). */
export function applyWakeSpec(spec: WakeSpec, base: readonly EventName[]): EventName[] {
  if (spec.kind === "replace") return [...spec.events];
  const selected = new Set<EventName>(base);
  for (const mod of spec.modifiers) {
    if (mod.op === "+") {
      selected.add(mod.event);
      continue;
    }
    selected.delete(mod.event);
  }
  return [...selected];
}

/** Validates and resolves wake entries against `base` in one call. */
export function resolveWakeEvents(
  entries: readonly string[],
  base: readonly EventName[],
  where: string,
): EventName[] {
  return applyWakeSpec(parseWakeEntries(entries, where), base);
}

/** The events a watching orchestrator is woken for when the workflow does not say: the decisions, and the alerts that need a person. */
export function defaultWakeEvents(): EventName[] {
  return EVENT_NAMES.filter((name) => specOf(name).kind === "decision" || specOf(name).wake === true);
}

function specOf(name: EventName): EventSpec {
  return EVENTS[name];
}

/** How an iteration can end: the `ends.iteration` words of the events above. */
export type IterationOutcome = {
  [K in EventName]: (typeof EVENTS)[K] extends { ends: { iteration: infer O } } ? O : never;
}[EventName];

/** How a loop run can end: the `ends.loop` words of the events above. */
export type LoopEnd = {
  [K in EventName]: (typeof EVENTS)[K] extends { ends: { loop: infer O } } ? O : never;
}[EventName];

type Closes = "iteration" | "loop";

/** The events that close `what`, each with the word that says how, read from the `ends` of the registry. */
function closingEvents(what: Closes): Readonly<Record<string, string>> {
  const closing: Record<string, string> = {};
  for (const name of EVENT_NAMES) {
    const ends = specOf(name).ends;
    if (ends !== undefined && what in ends) closing[name] = (ends as Record<string, string>)[what] as string;
  }
  return closing;
}

/** Iteration-closing event -> its outcome ("iteration_done" -> "done"). */
export const ITERATION_OUTCOME = closingEvents("iteration") as Readonly<Record<string, IterationOutcome>>;

/** Loop-closing event -> how the loop ended ("loop_signalled" -> "signalled"). */
export const LOOP_END = closingEvents("loop") as Readonly<Record<string, LoopEnd>>;
