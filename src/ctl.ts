import { messageOf } from "./error-message.ts";
import { resolve } from "node:path";
import { loadWorkflow, runDirNameOf, DEFAULT_WORKFLOW_FILE, WorkflowMissingError, type Workflow } from "./workflow.ts";
import { selfCommand } from "./self-command.ts";
import { GitCli } from "./git-probe.ts";
import { buildReport, formatReport } from "./report.ts";
import { EMPTY_USAGE } from "./report-usage.ts";
import { readTranscripts } from "./transcript-stats.ts";
import type { ChoiceOverride } from "./agent-choice.ts";
import { AGENT_NAMES, profileFor } from "./agents/index.ts";
import { homedir } from "node:os";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { renderUnit, unitNameFor } from "./service-unit.ts";
import { requiredValue, splitFlag } from "./flags.ts";
import { describeSummary, summarizeJournal } from "./journal-summary.ts";
import { describeNextSession } from "./next-session.ts";
import { checkAnswer, checkStop, type AnswerRequest, type LoopLiveness } from "./operator-checks.ts";
import { isNearDiskFloor, readHostReadings } from "./preflight.ts";
import { RunDir, isProcessAlive } from "./run-dir.ts";
import { listOrders, orderCommand } from "./order-commands.ts";
import { DEFAULT_TAIL_OPTIONS, formatTranscriptTail, latestTranscriptIn, readTranscriptTail } from "./transcript-tail.ts";
import {
  analyzeJournal,
  formatAlerts,
  formatModelReport,
  formatRowReport,
  formatStatusHealth,
  parseSince,
} from "./analytics.ts";
import { extractDecisions, formatDecisions, searchDecisions } from "./decisions.ts";
import type { LoopEvent } from "./event-registry.ts";

const USAGE = `usage:
  status                       what runs, what waits, what finished, what was decided
  answer <id> [--why <reason>] <label>...   one label per question of a needs_answer event; --why is for the journal, not the worker
  reply  <id> [--why <reason>] <text>       the free-text reply to a needs_reply event; --why is for the journal, not the worker
  use <harness> [--model <id>] [--effort <value>]  run the next session on that harness (${AGENT_NAMES.join(", ")});
                                      anything not said comes from the workflow; a running session is
                                      never interrupted
  use --reset                          remove the override: the workflow's settings apply again
  stop                         finish after the current iteration, then exit
  pause [--why <reason>]       hold before the next iteration and freeze ask timeouts until resumed
  resume                       clear a pause so the loop continues
  steer [--why <reason>] <text>  cancel the running turn, keep the session alive, and send <text> next
  tail [--turns n] [--tools n] [--chars n] [--json]  readable recent turns and tool calls from the newest transcript
  order [--for <row>] [--after <row>] <text>   an order given to matching sessions until a commit's \`Order-Done: <n>\` closes it
  order close <n> [--why <evidence>]   close it yourself
  orders                       the open orders, then the closed ones with who closed them and on what evidence
  decisions [--query <terms>] [--row <id>] [--last n] [--json]  search past operator answers, replies, and --why rationales
  service print|install [run.ts flags...]   the systemd user unit that starts the loop at boot and
                                      restarts a crash; install writes it, enabling it is yours to do
  report [--since <48h|7d|ISO>] [--by model|row] [--json]   per agent/outcome, per model, or per row;
                                      drift alerts, restarts, limit waits, and where the time went
every command: --repo <dir> picks the repository (default: cwd), whose autopilot.yaml names the run
directory; --run-dir <dir> or AUTOPILOT_RUN_DIR names it outright (needed only when autopilot.yaml is not YAML)`;

async function livenessOf(runDir: RunDir): Promise<LoopLiveness> {
  const pid = await runDir.lockHolder();
  return { pid, alive: pid !== null && isProcessAlive(pid) };
}

async function status(context: RunContext, repoRoot: string): Promise<string> {
  const { pid, alive } = await livenessOf(context.runDir);
  const events = await context.runDir.readEvents();
  const summary = summarizeJournal(events);
  const paused = await context.runDir.readPause();
  const pauseLine = paused === null
    ? []
    : [`paused: ${paused.reason ?? "by operator"}${paused.at ? ` (since ${paused.at})` : ""}`];
  const healthLines = formatStatusHealth(analyzeJournal(events, alive ? { nowMs: Date.now() } : {}));
  const hint = `orchestrating this loop? \`autopilot guide --repo ${repoRoot}\` says how`;
  return [describeSummary(summary, pid, alive, await nextSessionLines(context)), ...pauseLine, ...(await diskLines(context, repoRoot)), ...healthLines, hint].join("\n");
}

async function diskLines(context: RunContext, repoRoot: string): Promise<string[]> {
  const { freeBytes } = await readHostReadings(repoRoot);
  return lowDiskLines(freeBytes ?? null, context.workflow?.minFreeGb ?? 1);
}

/** Said while there is still room to act, since below the floor no session starts. */
export function lowDiskLines(freeBytes: number | null, minFreeGb: number): string[] {
  if (freeBytes === null || !isNearDiskFloor(freeBytes, minFreeGb)) return [];
  return [`disk low: ${(freeBytes / 1024 ** 3).toFixed(1)} GiB free, no session starts below ${minFreeGb} GiB; \`autopilot worktrees\` lists finished ones to remove`];
}

/** Writes the answer or reply the loop waits on, after checking the journal and the lock say one does. */
async function giveAnswer(runDir: RunDir, request: AnswerRequest, why: string | undefined): Promise<string> {
  const summary = summarizeJournal(await runDir.readEvents());
  const notes = checkAnswer(summary, await livenessOf(runDir), request);
  const text = request.kind === "reply" ? request.values.join(" ") : request.values;
  await runDir.writeAnswer(request.id, text, why);
  return [`${request.kind === "reply" ? "replied" : "answered"} ${request.id}`, ...notes, ...whyNote(request, why)].join("\n");
}

/**
 * Says where `--why` goes, because orchestrators put the answer's substance there: two rejections whose defects
 * were only in `--why` reached the workers as a bare label, and each asked again what was wrong (2026-12-08, 2026-12-11).
 */
function whyNote(request: AnswerRequest, why: string | undefined): string[] {
  if (why === undefined) return [];
  const sent = request.values.map((value) => JSON.stringify(value)).join(", ");
  return [`note: the worker receives only ${sent}; --why is kept in the journal and never sent to it. To tell the worker why, put it in the ${request.kind === "reply" ? "reply" : "answer"} text itself.`];
}

async function stop(runDir: RunDir): Promise<string> {
  const loop = await livenessOf(runDir);
  const nothing = checkStop(loop);
  if (nothing !== null) return nothing;
  await runDir.requestStop();
  const open = summarizeJournal(await runDir.readEvents()).open;
  const now = open === null ? "between iterations" : `after iteration #${open.n}`;
  return `stop requested: the loop (pid ${loop.pid}) exits ${now}`;
}

async function pause({ context, argv }: CtlInvocation): Promise<string> {
  const { values, why } = splitWhy(argv.slice(1));
  const reason = why ?? (values.length > 0 ? values.join(" ") : undefined);
  const state = await context.runDir.requestPause(reason);
  return state.reason === null ? "paused (run `autopilot resume` to continue)" : `paused: ${state.reason}`;
}

async function resume({ context }: CtlInvocation): Promise<string> {
  const had = (await context.runDir.readPause()) !== null;
  await context.runDir.clearPause();
  return had ? "resumed" : "not paused";
}

async function steer({ context, argv }: CtlInvocation): Promise<string> {
  const { values, why } = splitWhy(argv.slice(1));
  const text = values.join(" ").trim();
  if (text === "") throw unknownCommand(argv);
  const loop = await livenessOf(context.runDir);
  if (!loop.alive) throw new Error("no loop runs here, so nothing would receive a steer; start the loop or use `autopilot order`");
  const open = summarizeJournal(await context.runDir.readEvents()).open;
  if (open === null) throw new Error("no iteration is running right now; use `autopilot order` to queue work for the next session");
  const pendingReply = open.pending.find((ask) => ask.kind === "reply");
  if (pendingReply !== undefined) {
    throw new Error(`the worker already stopped and waits on ${pendingReply.id}: use \`autopilot reply ${pendingReply.id}\` instead`);
  }
  await context.runDir.writeSteer(text, why);
  return `steer queued for iteration #${open.n} (pid ${loop.pid})`;
}

async function tail({ context, argv }: CtlInvocation): Promise<string> {
  const flags = argv.slice(1);
  const file = await latestTranscriptIn(context.runDir.path);
  if (file === null) return `no transcript yet in ${context.runDir.path}`;
  const parsed = await readTranscriptTail(join(context.runDir.path, file), file);
  const maxTurns = positiveIntFlag(flags, "--turns", DEFAULT_TAIL_OPTIONS.maxTurns);
  const maxTools = nonNegativeIntFlag(flags, "--tools", DEFAULT_TAIL_OPTIONS.maxTools);
  const maxChars = positiveIntFlag(flags, "--chars", DEFAULT_TAIL_OPTIONS.maxChars);
  if (flags.includes("--json")) {
    return JSON.stringify({ ...parsed, turns: parsed.turns.slice(-maxTurns) }, null, 2);
  }
  return formatTranscriptTail(parsed, { maxTurns, maxTools, maxChars });
}

function positiveIntFlag(flags: string[], name: string, fallback: number): number {
  const raw = requiredValue(flags, name, "a positive integer");
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name}: expected a positive integer, got ${JSON.stringify(raw)}`);
  return n;
}

function nonNegativeIntFlag(flags: string[], name: string, fallback: number): number {
  const raw = requiredValue(flags, name, "a non-negative integer");
  if (raw === null) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name}: expected a non-negative integer, got ${JSON.stringify(raw)}`);
  return n;
}

/**
 * Splits `--why <reason>` off an answer's or reply's arguments wherever it sits; the reason goes in the journal
 * and never into the text sent to the worker.
 */
export function splitWhy(args: string[]): { values: string[]; why?: string } {
  const { value, rest } = splitFlag(args, "--why", "a reason for the journal");
  return value === null ? { values: rest } : { why: value, values: rest };
}

const USE_FLAGS: Record<string, string> = {
  "--model": "a model id the harness offers",
  "--effort": "an effort the harness offers",
};

/**
 * The choice `ctl use` records. The agent is checked now, against the ones the loop can drive; the
 * model and effort can only be checked by the next session, which is the one place the agent lists them.
 *
 * @example
 * useArguments(["devin", "--model", "swe-2-high"]);
 * // => { agent: "devin", model: "swe-2-high", effort: null }
 */
export function useArguments(args: string[]): ChoiceOverride {
  const [name, ...flags] = args;
  const agent = profileFor(name).name;
  for (let at = 0; at < flags.length; at += 2) {
    const flag = flags[at] ?? "";
    if (!(flag in USE_FLAGS)) {
      throw new Error(`ctl use takes --model and --effort, got ${JSON.stringify(flag)}`);
    }
  }
  return {
    agent,
    model: requiredValue(flags, "--model", USE_FLAGS["--model"] ?? ""),
    effort: requiredValue(flags, "--effort", USE_FLAGS["--effort"] ?? ""),
  };
}

/** Takes `--repo <dir>` off the arguments; the rest is the command. */
export function splitRepo(argv: string[], cwd: string): { repoRoot: string; rest: string[] } {
  const { value, rest } = splitFlag(argv, "--repo", "a repository directory");
  return { repoRoot: value === null ? resolve(cwd) : resolve(cwd, value), rest };
}

/** Takes `--workflow <file>` off the arguments; null when none is named. */
export function splitWorkflow(argv: string[]): { workflow: string | null; rest: string[] } {
  const { value, rest } = splitFlag(argv, "--workflow", "a workflow file");
  return { workflow: value, rest };
}

/**
 * The run directory of a repository: the one its workflow names. The workflow is the repository's own
 * autopilot.yaml, or the file `--workflow` names, which must exist. Every command that reads or writes the run
 * directory resolves it here, so `stop`, `answer` and `status` reach the directory the loop actually uses.
 */
export async function runDirFor(repoRoot: string, workflowFlag: string | null = null): Promise<RunDir> {
  const { runDir, workflow, problem } = await runContextFor(repoRoot, workflowFlag);
  if (workflow === null) throw new Error(problem ?? "the workflow does not read");
  return runDir;
}

/** What an operator command knows of a repository: its run directory always, its workflow when that reads. */
export type RunContext = { runDir: RunDir; workflow: Workflow | null; problem: string | null };

/**
 * The run directory of a repository and, when it reads, the workflow that named it. A workflow that does
 * not read still names its run directory unless it is not YAML at all, so `stop`, `answer` and `status`
 * keep working while the loop runs on the workflow it last read; `problem` says why it does not read.
 * `--run-dir` and AUTOPILOT_RUN_DIR name the directory outright, in that order of precedence.
 */
export async function runContextFor(repoRoot: string, workflowFlag: string | null = null, runDirFlag: string | null = null): Promise<RunContext> {
  const named = workflowFlag !== null;
  const file = resolve(repoRoot, named ? workflowFlag : DEFAULT_WORKFLOW_FILE);
  const given = runDirFlag === null ? process.env["AUTOPILOT_RUN_DIR"] : resolve(runDirFlag);
  try {
    const workflow = await loadWorkflow(file, named);
    return { runDir: runDirOf(repoRoot, workflow, given), workflow, problem: null };
  } catch (error) {
    if (error instanceof WorkflowMissingError) throw error;
    const problem = messageOf(error);
    const name = given ?? (await runDirNameOf(file).catch(() => null));
    if (name === null) {
      throw new Error(`${problem}\nit does not read as YAML, so it cannot name the run directory either: say which with --run-dir <dir>`);
    }
    return { runDir: new RunDir(resolve(repoRoot, name)), workflow: null, problem };
  }
}

/** The run directory a workflow names, unless `given` (the flag or AUTOPILOT_RUN_DIR) says another. */
export function runDirOf(repoRoot: string, workflow: Workflow, given: string | undefined = process.env["AUTOPILOT_RUN_DIR"]): RunDir {
  return new RunDir(resolve(given ?? resolve(repoRoot, workflow.runDir)));
}

/** Takes `--run-dir <dir>` off the arguments; null when none is named. */
export function splitRunDir(argv: string[]): { runDir: string | null; rest: string[] } {
  const { value, rest } = splitFlag(argv, "--run-dir", "a run directory");
  return { runDir: value, rest };
}

/** The lines that say what the next session runs on, or why that cannot be said while the workflow does not read. */
async function nextSessionLines(context: RunContext): Promise<string[]> {
  if (context.workflow === null) {
    return [`next session: not worked out, because the workflow does not read: ${context.problem}`, "  a running loop keeps the workflow it last read; `autopilot validate` shows the error"];
  }
  return describeNextSession(context.runDir, context.workflow);
}

function sliceEventsSince(events: readonly LoopEvent[], sinceMs: number): LoopEvent[] {
  const first = events.findIndex((event) => event.type === "iteration_started" && Date.parse(String(event["at"])) >= sinceMs);
  return first === -1 ? [] : events.slice(first);
}

async function decisions({ context, argv }: CtlInvocation): Promise<string> {
  const flags = argv.slice(1);
  const json = flags.includes("--json");
  const withoutJson = flags.filter((flag) => flag !== "--json");
  const { value: queryFlag, rest: afterQuery } = splitFlag(withoutJson, "--query", "search terms");
  const { value: rowFlag, rest: afterRow } = splitFlag(afterQuery, "--row", "a backlog row id");
  const { value: lastFlag, rest: positional } = splitFlag(afterRow, "--last", "a positive integer");
  const badFlag = positional.find((arg) => arg.startsWith("-"));
  if (badFlag !== undefined) throw new Error(`decisions: unknown flag ${JSON.stringify(badFlag)}`);
  let last: number | undefined;
  if (lastFlag !== null) {
    const n = Number(lastFlag);
    if (!Number.isInteger(n) || n < 1) throw new Error(`--last: expected a positive integer, got ${JSON.stringify(lastFlag)}`);
    last = n;
  }
  const query = queryFlag ?? (positional.length > 0 ? positional.join(" ") : undefined);
  const all = extractDecisions(await context.runDir.readEvents());
  const hits = searchDecisions(all, {
    ...(query === undefined ? {} : { query }),
    ...(rowFlag === null ? {} : { row: rowFlag }),
    ...(last === undefined ? {} : { last }),
  });
  if (json) return JSON.stringify(hits, null, 2);
  return formatDecisions(hits, {
    total: all.length,
    ...(query === undefined ? {} : { query }),
    ...(rowFlag === null ? {} : { row: rowFlag }),
  });
}

async function report({ context, repoRoot, argv }: CtlInvocation): Promise<string> {
  const flags = argv.slice(1);
  const json = flags.includes("--json");
  const withoutJson = flags.filter((flag) => flag !== "--json");
  const { value: sinceFlag, rest: afterSince } = splitFlag(withoutJson, "--since", "a duration like 24h, 48h, 7d or an ISO timestamp");
  const { value: byFlag, rest: stray } = splitFlag(afterSince, "--by", "model or row");
  if (stray.length > 0) throw new Error(`report: unknown argument ${JSON.stringify(stray[0])}`);
  if (byFlag !== null && byFlag !== "model" && byFlag !== "row") {
    throw new Error(`--by: expected "model" or "row", got ${JSON.stringify(byFlag)}`);
  }
  const sinceMs = sinceFlag === null ? undefined : parseSince(sinceFlag);
  const events = await context.runDir.readEvents();
  if (events.length === 0) return `no iterations yet: ${context.runDir.path}/events.jsonl holds no events`;
  const analytics = analyzeJournal(events, sinceMs === undefined ? {} : { sinceMs });
  if (byFlag === "model") return json ? JSON.stringify(analytics, null, 2) : formatModelReport(analytics);
  if (byFlag === "row") return json ? JSON.stringify(analytics, null, 2) : formatRowReport(analytics);
  const scopedEvents = sinceMs === undefined ? events : sliceEventsSince(events, sinceMs);
  if (scopedEvents.length === 0) {
    return json
      ? JSON.stringify({ rows: [], restarts: [], limitWaits: [], limitSwitches: 0, time: null, usage: EMPTY_USAGE, alerts: analytics.alerts }, null, 2)
      : `no iterations since ${sinceFlag}`;
  }
  const git = new GitCli(repoRoot);
  const built = await buildReport({
    events: scopedEvents,
    headNow: await git.head(),
    countCommits: (ranges) => git.countCommits(ranges),
    transcripts: await readTranscripts(context.runDir.path),
  });
  if (json) return JSON.stringify({ ...built, alerts: analytics.alerts }, null, 2);
  const alertLines = formatAlerts(analytics.alerts);
  return alertLines.length > 0 ? `${formatReport(built)}\n\n${alertLines.join("\n")}` : formatReport(built);
}

/** The unit for a repository, built from where this checkout lives and which node runs it. */
export async function service(action: string, repoRoot: string, runArguments: string[]): Promise<string> {
  const unit = renderUnit({ repoRoot, command: selfCommand(), home: homedir(), runArguments, callerPath: process.env["PATH"] ?? "" });
  if (action === "print") return unit;
  if (action !== "install") throw new Error(`ctl service takes print or install, got ${JSON.stringify(action)}`);
  const dir = join(homedir(), ".config/systemd/user");
  const name = unitNameFor(repoRoot);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), unit);
  return `wrote ${join(dir, name)}\nstop any loop started by hand in ${repoRoot} first (one loop per run directory), then:\n  systemctl --user daemon-reload && systemctl --user enable --now ${name}\nto keep it down across a reboot after \`ctl stop\`: systemctl --user disable ${name}`;
}

/** One operator command line, after the flags every command shares were taken off. */
type CtlInvocation = {
  context: RunContext;
  repoRoot: string;
  /** The `--workflow` flag as given, or null. */
  workflow: string | null;
  /** The command's name and its own arguments. */
  argv: string[];
};

function unknownCommand(argv: string[]): Error {
  return new Error(`unknown or incomplete command "${argv.join(" ")}"\n${USAGE}`);
}

async function use({ context, argv }: CtlInvocation): Promise<string> {
  const { runDir } = context;
  if (argv[1] !== "--reset") {
    await runDir.writeChoice(useArguments(argv.slice(1)));
    return (await nextSessionLines(context)).join("\n");
  }
  // A choice file that does not read is still one to remove.
  const had = (await runDir.readChoice().catch(() => ({}))) !== null;
  await runDir.clearChoice();
  return [had ? "override removed" : "no override was set", ...(await nextSessionLines(context))].join("\n");
}

function answerOf(kind: AnswerRequest["kind"]): (invocation: CtlInvocation) => Promise<string> {
  return async ({ context, argv }) => {
    const [, id, ...rest] = argv;
    const { values, why } = splitWhy(rest);
    if (!id || values.length === 0) throw unknownCommand(argv);
    return giveAnswer(context.runDir, { id, kind, values }, why);
  };
}

/** Every operator command; a new one is one entry here, and `autopilot <name>` routes to it. */
const CTL_COMMANDS: Record<string, (invocation: CtlInvocation) => Promise<string>> = {
  status: ({ context, repoRoot }) => status(context, repoRoot),
  answer: answerOf("question"),
  reply: answerOf("reply"),
  use,
  stop: ({ context }) => stop(context.runDir),
  pause,
  resume,
  steer,
  tail,
  order: ({ context, argv }) => orderCommand(context.runDir.path, argv.slice(1)),
  orders: ({ context }) => listOrders(context.runDir.path),
  decisions,
  report,
  service: ({ repoRoot, workflow, argv }) =>
    service(argv[1] ?? "", repoRoot, workflow === null ? argv.slice(2) : ["--workflow", resolve(repoRoot, workflow), ...argv.slice(2)]),
};

/** Whether `autopilot <name>` is an operator command, run by {@link runCtl}. */
export function isCtlCommand(name: string): boolean {
  return Object.hasOwn(CTL_COMMANDS, name);
}

/**
 * Runs one operator command against the run directory the repository's workflow names.
 *
 * @example
 * await runCtl(["stop", "--repo", "."]); // "stop requested: the loop (pid 4242) exits after this iteration"
 */
export async function runCtl(args: string[]): Promise<string> {
  const { repoRoot, rest: afterRepo } = splitRepo(args, process.cwd());
  const { workflow, rest: afterWorkflow } = splitWorkflow(afterRepo);
  const { runDir: runDirFlag, rest: argv } = splitRunDir(afterWorkflow);
  const context = await runContextFor(repoRoot, workflow, runDirFlag);
  const name = argv[0] ?? "";
  // hasOwn, not a lookup alone: `toString` names no command but finds one on the object's prototype.
  const command = isCtlCommand(name) ? CTL_COMMANDS[name] : undefined;
  if (command === undefined) throw unknownCommand(argv);
  return command({ context, repoRoot, workflow, argv });
}
