import { open, readdir, readFile, readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { nextBacklogRows, type BacklogRow } from "./backlog-source.ts";
import { runContextFor } from "./ctl.ts";
import { messageOf } from "./error-message.ts";
import { GitCli } from "./git-probe.ts";
import { doneCommitRangesSince, summarizeJournal, type JournalEvent, type OpenIteration } from "./journal-summary.ts";
import { isProcessAlive } from "./run-dir.ts";
import { latestTranscriptIn } from "./transcript-tail.ts";
import type { Workflow } from "./workflow.ts";

/** One autopilot loop process or systemd unit discovered on this host. */
export type DiscoveredLoop = {
  pid: number | null;
  repoRoot: string;
  workflowFlag: string | null;
  runDirFlag: string | null;
  source: "proc" | "systemd" | "flag";
};

/** Fast tail-only snapshot of an active `acp-*.jsonl` transcript. */
export type LiveTranscriptInfo = {
  file: string;
  lastFrameAtMs: number | null;
  contextUsed: number | null;
  contextSize: number | null;
  contextPct: number | null;
  costUsd: number | null;
  activeTool: string | null;
  lastTool: string | null;
  lastMessage: string | null;
};

/** Context window occupancy reported by the live agent via ACP `usage_update`. */
export type WorkerContext = {
  used: number;
  size: number;
  pct: number | null;
};

export type WorkerState =
  | "working"
  | "waiting"
  | "paused"
  | "rate_limited"
  | "idle"
  | "stopped"
  | "dead";

/** One commit shipped by a finished iteration since local midnight. */
export type TodayCommit = {
  hash: string;
  subject: string;
  row: string;
  at: string;
};

/** Live operational snapshot of one autopilot worker for `autopilot ps`. */
export type WorkerSnapshot = {
  repoRoot: string;
  runDir: string | null;
  pid: number | null;
  alive: boolean;
  source: DiscoveredLoop["source"];
  state: WorkerState;
  loopStatus: string;
  iteration: number | null;
  row: string | null;
  startedAt: string | null;
  elapsedMs: number | null;
  sessionId: string | null;
  harness: string | null;
  model: string | null;
  effort: string | null;
  mode: string | null;
  context: WorkerContext | null;
  compactions: number;
  costUsd: number | null;
  lastFrameAgoMs: number | null;
  pending: number;
  running: string[];
  rateLimitedUntil: string | null;
  pausedReason: string | null;
  activity: string;
  problem: string | null;
  today: TodayCommit[];
  next: BacklogRow[];
};

const DEFAULT_TAIL_BYTES = 512 * 1024;
const USAGE_FALLBACK_BYTES = 4 * 1024 * 1024;
const MAX_PS_TODAY_COMMITS = 5;
const MAX_PS_NEXT_ROWS = 3;
const MAX_PS_TITLE_CHARS = 96;
const PS_FIELD_INDENT = "            ";

/** Epoch milliseconds for local midnight (00:00:00.000) on the date of `nowMs`. */
export function localMidnightMs(nowMs: number): number {
  const day = new Date(nowMs);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "error", "cancelled", "canceled"]);
const NODE_VALUE_FLAGS = new Set(["-r", "--require", "--import", "--loader", "--conditions", "-C", "--env-file"]);

/**
 * Recognizes an `autopilot run` process from its `/proc/<pid>` argv + cwd and resolves
 * `--repo`, `--workflow`, and `--run-dir`. Ignores shell wrappers and non-`run` subcommands.
 */
export function parseRunProc(
  pid: number,
  cwd: string,
  argv: readonly string[],
): DiscoveredLoop | null {
  const commandIndex = findAutopilotCommandIndex(argv);
  if (commandIndex === -1 || argv[commandIndex] !== "run") return null;

  let repoArg: string | null = null;
  let workflowFlag: string | null = null;
  let runDirArg: string | null = null;

  for (let i = commandIndex + 1; i < argv.length; i++) {
    const token = argv[i] ?? "";
    const next = argv[i + 1];
    if (token === "--repo" && next !== undefined) {
      repoArg = next;
      i += 1;
    } else if (token.startsWith("--repo=")) {
      repoArg = token.slice("--repo=".length);
    } else if (token === "--workflow" && next !== undefined) {
      workflowFlag = next;
      i += 1;
    } else if (token.startsWith("--workflow=")) {
      workflowFlag = token.slice("--workflow=".length);
    } else if (token === "--run-dir" && next !== undefined) {
      runDirArg = next;
      i += 1;
    } else if (token.startsWith("--run-dir=")) {
      runDirArg = token.slice("--run-dir=".length);
    }
  }

  return {
    pid,
    repoRoot: repoArg === null ? resolve(cwd) : resolve(cwd, repoArg),
    workflowFlag,
    runDirFlag: runDirArg === null ? null : resolve(cwd, runDirArg),
    source: "proc",
  };
}

/** Discovers live `autopilot run` loops on Linux via `/proc`. */
export async function discoverLiveLoops(procRoot = "/proc"): Promise<DiscoveredLoop[]> {
  const entries = await readdir(procRoot).catch(() => null);
  if (entries === null) return [];

  const pids = entries
    .filter((entry) => /^\d+$/.test(entry))
    .map((entry) => Number(entry))
    .filter((pid) => pid !== process.pid);

  const discovered = await Promise.all(
    pids.map(async (pid): Promise<DiscoveredLoop | null> => {
      const raw = await readFile(join(procRoot, String(pid), "cmdline")).catch(() => null);
      if (raw === null || raw.length === 0) return null;
      const argv = raw.toString("utf8").split("\0").filter((part) => part !== "");
      if (findAutopilotCommandIndex(argv) === -1) return null;
      const cwd = await readlink(join(procRoot, String(pid), "cwd")).catch(() => null);
      if (cwd === null) return null;
      return parseRunProc(pid, cwd, argv);
    }),
  );

  return dedupeLoops(discovered.filter((loop): loop is DiscoveredLoop => loop !== null));
}

/** Parses `WorkingDirectory=` and `ExecStart=` from an autopilot systemd user unit. */
export function parseSystemdUnit(content: string): DiscoveredLoop | null {
  let workingDir = "";
  let execStart = "";

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("WorkingDirectory=")) {
      workingDir = unquoteSystemdValue(line.slice("WorkingDirectory=".length).trim());
    } else if (line.startsWith("ExecStart=")) {
      execStart = line.slice("ExecStart=".length).trim();
    }
  }

  if (execStart === "") return null;
  const argv = splitShellWords(execStart);
  if (argv.length === 0) return null;
  argv[0] = (argv[0] ?? "").replace(/^[-@+!:]+/, "");

  const parsed = parseRunProc(0, workingDir || "/", argv);
  return parsed === null ? null : { ...parsed, pid: null, source: "systemd" };
}

/** Discovers autopilot loops registered as systemd user units (`*.service` running `autopilot run`). */
export async function discoverSystemdLoops(
  unitDir = join(homedir(), ".config/systemd/user"),
): Promise<DiscoveredLoop[]> {
  const entries = await readdir(unitDir).catch(() => null);
  if (entries === null) return [];
  const unitFiles = entries.filter((name) => name.endsWith(".service"));
  const parsed = await Promise.all(
    unitFiles.map(async (name): Promise<DiscoveredLoop | null> => {
      const text = await readFile(join(unitDir, name), "utf8").catch(() => null);
      return text === null ? null : parseSystemdUnit(text);
    }),
  );
  return dedupeLoops(parsed.filter((loop): loop is DiscoveredLoop => loop !== null));
}

/**
 * Reads only the trailing `maxTailBytes` of an active `acp-*.jsonl` transcript to extract
 * live context occupancy, cost, active/last tool (resolved by `toolCallId`), and last assistant text.
 * If large tool output pushed the last `usage_update` past `maxTailBytes`, scans a wider window
 * (matching only `usage_update` lines) so context occupancy stays visible without parsing the whole file.
 */
export async function readLiveTranscript(
  path: string,
  file: string,
  maxTailBytes = DEFAULT_TAIL_BYTES,
): Promise<LiveTranscriptInfo> {
  const { text, truncated } = await readTailText(path, maxTailBytes);
  let lastFrameAtMs: number | null = null;
  let contextUsed: number | null = null;
  let contextSize: number | null = null;
  let costUsd: number | null = null;

  const toolById = new Map<string, { label: string; status: string }>();
  let lastToolId: string | null = null;
  let currentMessage = "";
  let lastMessage: string | null = null;

  for (const line of text.split("\n")) {
    if (line === "") continue;
    const parsed = parseOuterFrame(line);
    if (parsed === null) continue;
    lastFrameAtMs = parsed.atMs;

    const { message } = parsed;
    if (message["method"] === "session/prompt") {
      currentMessage = "";
      continue;
    }

    const result = message["result"] as { stopReason?: unknown } | undefined;
    if (typeof result?.stopReason === "string") {
      for (const tool of toolById.values()) {
        if (!TERMINAL_TOOL_STATUSES.has(tool.status)) tool.status = "completed";
      }
      continue;
    }

    if (message["method"] !== "session/update") continue;
    const update = (message["params"] as { update?: Record<string, unknown> } | undefined)?.update;
    if (update === undefined) continue;
    const kind = update["sessionUpdate"];

    if (kind === "usage_update") {
      if (typeof update["used"] === "number") contextUsed = update["used"];
      if (typeof update["size"] === "number") contextSize = update["size"];
      const amount = (update["cost"] as { amount?: unknown } | undefined)?.amount;
      if (typeof amount === "number") costUsd = amount;
      continue;
    }

    if (kind === "tool_call") {
      currentMessage = "";
      const id = typeof update["toolCallId"] === "string"
        ? update["toolCallId"]
        : `tool-${toolById.size + 1}`;
      const status = typeof update["status"] === "string" ? update["status"] : "in_progress";
      toolById.set(id, { label: toolLabelOf(update) ?? "tool", status });
      lastToolId = id;
      continue;
    }

    if (kind === "tool_call_update") {
      const id = typeof update["toolCallId"] === "string" ? update["toolCallId"] : null;
      if (id === null) continue;
      const existing = toolById.get(id);
      const status = typeof update["status"] === "string"
        ? update["status"]
        : (existing?.status ?? "in_progress");
      const freshLabel = toolLabelOf(update);
      const label = existing !== undefined
        ? (freshLabel !== null && hasRawTarget(update) ? freshLabel : existing.label)
        : (freshLabel ?? "tool");
      toolById.set(id, { label, status });
      lastToolId = id;
      continue;
    }

    if (kind === "agent_message_chunk") {
      const chunk = (update["content"] as { text?: unknown } | undefined)?.text;
      if (typeof chunk === "string" && chunk !== "") {
        currentMessage += chunk;
        const cleaned = compact(currentMessage, 140);
        if (cleaned !== "") lastMessage = cleaned;
      }
    }
  }

  if (contextUsed === null && truncated) {
    const wider = await readTailText(path, Math.max(USAGE_FALLBACK_BYTES, maxTailBytes * 8));
    for (const line of wider.text.split("\n")) {
      if (!line.includes("usage_update")) continue;
      const parsed = parseOuterFrame(line);
      if (parsed === null || parsed.message["method"] !== "session/update") continue;
      const update = (parsed.message["params"] as { update?: Record<string, unknown> } | undefined)?.update;
      if (update?.["sessionUpdate"] !== "usage_update") continue;
      if (typeof update["used"] === "number") contextUsed = update["used"];
      if (typeof update["size"] === "number") contextSize = update["size"];
      const amount = (update["cost"] as { amount?: unknown } | undefined)?.amount;
      if (typeof amount === "number") costUsd = amount;
    }
  }

  let activeTool: string | null = null;
  for (const tool of toolById.values()) {
    if (!TERMINAL_TOOL_STATUSES.has(tool.status)) activeTool = tool.label;
  }
  const lastTool = lastToolId === null ? null : (toolById.get(lastToolId)?.label ?? null);
  const contextPct =
    contextUsed !== null && contextSize !== null && contextSize > 0
      ? Math.round((contextUsed / contextSize) * 100)
      : null;

  return {
    file,
    lastFrameAtMs,
    contextUsed,
    contextSize,
    contextPct,
    costUsd,
    activeTool,
    lastTool,
    lastMessage,
  };
}

/** Builds a full operational snapshot for one discovered loop. */
export async function inspectWorker(
  loop: DiscoveredLoop,
  nowMs = Date.now(),
): Promise<WorkerSnapshot> {
  const ctxResult = await runContextFor(loop.repoRoot, loop.workflowFlag, loop.runDirFlag).then(
    (context) => ({ context, error: null as string | null }),
    (error: unknown) => ({ context: null, error: messageOf(error) }),
  );

  if (ctxResult.context === null) {
    const alive = loop.pid !== null && isProcessAlive(loop.pid);
    return {
      repoRoot: loop.repoRoot,
      runDir: null,
      pid: loop.pid,
      alive,
      source: loop.source,
      state: alive ? "working" : "stopped",
      loopStatus: "unknown",
      iteration: null,
      row: null,
      startedAt: null,
      elapsedMs: null,
      sessionId: null,
      harness: null,
      model: null,
      effort: null,
      mode: null,
      context: null,
      compactions: 0,
      costUsd: null,
      lastFrameAgoMs: null,
      pending: 0,
      running: [],
      rateLimitedUntil: null,
      pausedReason: null,
      activity: "unreadable workflow",
      problem: ctxResult.error,
      today: [],
      next: [],
    };
  }

  const { runDir, workflow, problem } = ctxResult.context;
  const pid = loop.pid ?? (await runDir.lockHolder());
  const alive = pid !== null && isProcessAlive(pid);
  const [events, paused] = await Promise.all([runDir.readEvents(), runDir.readPause()]);
  const [today, next] = await Promise.all([
    readTodayCommits(loop.repoRoot, events, nowMs),
    readNextBacklogRows(loop.repoRoot, workflow),
  ]);
  const summary = summarizeJournal(events);
  const open = summary.open;
  const compactions = open === null ? 0 : countIterationCompactions(events);

  let transcript: LiveTranscriptInfo | null = null;
  if (open !== null) {
    const latest = await latestTranscriptIn(runDir.path);
    if (latest !== null && !latest.endsWith(".gz")) {
      transcript = await readLiveTranscript(join(runDir.path, latest), latest).catch(() => null);
    }
  }

  const fallbackHarness = workflow?.harness ?? null;
  const harness = open?.ranOn?.agent ?? fallbackHarness;
  const harnessCfg = harness !== null ? workflow?.harnesses[harness] : undefined;
  const model = open?.ranOn?.model ?? harnessCfg?.model ?? null;
  const effort = open?.ranOn?.effort ?? harnessCfg?.effort ?? null;
  const mode = open?.mode ?? null;

  const state = resolveWorkerState(alive, summary.loop, open, paused !== null);
  const activity = describeActivity(alive, summary.loop, summary.haltReason, open, paused?.reason ?? null, summary.finished.length, transcript);
  const startedAtMs = open === null ? NaN : Date.parse(open.startedAt);
  const elapsedMs = Number.isFinite(startedAtMs) ? Math.max(0, nowMs - startedAtMs) : null;
  const lastFrameAgoMs =
    transcript?.lastFrameAtMs !== null && transcript?.lastFrameAtMs !== undefined
      ? Math.max(0, nowMs - transcript.lastFrameAtMs)
      : null;
  const context: WorkerContext | null =
    transcript !== null && transcript.contextUsed !== null && transcript.contextSize !== null
      ? { used: transcript.contextUsed, size: transcript.contextSize, pct: transcript.contextPct }
      : null;

  return {
    repoRoot: loop.repoRoot,
    runDir: runDir.path,
    pid,
    alive,
    source: loop.source,
    state,
    loopStatus: summary.loop,
    iteration: open?.n ?? null,
    row: open?.row ?? null,
    startedAt: open?.startedAt ?? null,
    elapsedMs,
    sessionId: open?.sessionId ?? null,
    harness,
    model,
    effort,
    mode,
    context,
    compactions,
    costUsd: transcript?.costUsd ?? null,
    lastFrameAgoMs,
    pending: open?.pending.length ?? 0,
    running: open?.running ?? [],
    rateLimitedUntil: open?.rateLimitedUntil ?? null,
    pausedReason: paused === null ? null : (paused.reason ?? "by operator"),
    activity,
    problem,
    today,
    next,
  };
}

/** Collects commits shipped by `iteration_done` ranges ending since local midnight, newest first. */
async function readTodayCommits(
  repoRoot: string,
  events: readonly JournalEvent[],
  nowMs: number,
): Promise<TodayCommit[]> {
  const ranges = doneCommitRangesSince(events, localMidnightMs(nowMs)).reverse();
  if (ranges.length === 0) return [];
  const git = new GitCli(repoRoot);
  const seen = new Set<string>();
  const commits: TodayCommit[] = [];

  for (const range of ranges) {
    // One unreadable range (gc'd object, shallow clone, or missing git dir) must not break the fleet view.
    const found = await git.commitSubjects(range.from, range.to).catch(() => null);
    if (found === null) continue;
    for (const entry of found) {
      if (seen.has(entry.hash)) continue;
      seen.add(entry.hash);
      commits.push({ hash: entry.hash, subject: entry.subject, row: range.row, at: range.endedAt });
    }
  }

  return commits;
}

/** Reads up to `MAX_PS_NEXT_ROWS` open rows from a markdown backlog; never executes `command` backlogs. */
async function readNextBacklogRows(
  repoRoot: string,
  workflow: Workflow | null,
): Promise<BacklogRow[]> {
  if (workflow === null || workflow.backlog.source !== "markdown") return [];
  const path = join(repoRoot, workflow.backlog.file);
  // A missing or unreadable backlog leaves `next` empty instead of failing `ps` for other loops.
  const text = await readFile(path, "utf8").catch(() => null);
  if (text === null) return [];
  return nextBacklogRows(text, workflow.backlog.marker, MAX_PS_NEXT_ROWS);
}

/** Lists live (and optionally stopped systemd) autopilot workers across this host. */
export async function listWorkers(options: {
  all?: boolean;
  repo?: string;
  nowMs?: number;
} = {}): Promise<WorkerSnapshot[]> {
  const live = await discoverLiveLoops();
  let targets: DiscoveredLoop[];

  if (options.repo !== undefined) {
    const repoRoot = resolve(options.repo);
    const matching = live.filter((loop) => loop.repoRoot === repoRoot);
    targets = matching.length > 0
      ? matching
      : [{ pid: null, repoRoot, workflowFlag: null, runDirFlag: null, source: "flag" }];
  } else if (options.all) {
    const units = await discoverSystemdLoops();
    targets = dedupeLoops([...live, ...units]);
  } else {
    targets = live;
  }

  const nowMs = options.nowMs ?? Date.now();
  const snapshots = await Promise.all(targets.map((loop) => inspectWorker(loop, nowMs)));
  return snapshots.sort((a, b) => Number(b.alive) - Number(a.alive) || a.repoRoot.localeCompare(b.repoRoot));
}

/** Formats worker snapshots into a concise multi-line report for `autopilot ps`. */
export function formatPs(
  workers: readonly WorkerSnapshot[],
  options: { all?: boolean } = {},
): string {
  if (workers.length === 0) {
    return options.all
      ? "no autopilot workers found"
      : "no active autopilot workers (use --all to include stopped systemd units)";
  }

  const aliveCount = workers.filter((w) => w.alive).length;
  const header = options.all
    ? `autopilot workers: ${workers.length} (${aliveCount} active)`
    : `active autopilot workers: ${workers.length}`;

  const blocks = workers.map(formatWorkerBlock);
  return `${header}\n\n${blocks.join("\n\n")}`;
}

function formatWorkerBlock(worker: WorkerSnapshot): string {
  const name = basename(worker.repoRoot) || worker.repoRoot;
  const titleParts = [
    name,
    `[${worker.state}]`,
    worker.pid === null ? "no pid" : `pid ${worker.pid}`,
    ...(worker.iteration === null ? [] : [`iter #${worker.iteration}`]),
    ...(worker.elapsedMs === null ? [] : [formatDuration(worker.elapsedMs)]),
  ];

  const lines = [
    titleParts.join("  "),
    `  dir:      ${worker.repoRoot}`,
  ];
  if (worker.row !== null && worker.row !== "") lines.push(`  row:      ${worker.row}`);
  const agentLine = formatAgentLine(worker);
  if (agentLine !== null) lines.push(`  agent:    ${agentLine}`);
  const contextLine = formatContextLine(worker);
  if (contextLine !== null) lines.push(`  context:  ${contextLine}`);
  lines.push(`  doing:    ${worker.activity}`);
  if (worker.pausedReason !== null && worker.state !== "paused") {
    lines.push(`  paused:   after this iteration (${worker.pausedReason})`);
  }
  if (worker.problem !== null) lines.push(`  problem:  ${worker.problem}`);
  lines.push(...formatTodayLines(worker.today));
  lines.push(...formatNextLines(worker.next));
  return lines.join("\n");
}

function formatTodayLines(commits: readonly TodayCommit[]): string[] {
  if (commits.length === 0) return ["  today:    none"];
  const shown = commits.slice(0, MAX_PS_TODAY_COMMITS);
  const lines = shown.map((commit, index) => {
    const prefix = index === 0 ? "  today:    " : PS_FIELD_INDENT;
    return `${prefix}${commit.hash} ${compact(commit.subject, MAX_PS_TITLE_CHARS)}`;
  });
  const remainder = commits.length - shown.length;
  if (remainder > 0) lines.push(`${PS_FIELD_INDENT}… (+${remainder} more)`);
  return lines;
}

function formatNextLines(rows: readonly BacklogRow[]): string[] {
  if (rows.length === 0) return ["  next:     none"];
  return rows.map((row, index) => {
    const prefix = index === 0 ? "  next:     " : PS_FIELD_INDENT;
    const title = row.title === "" ? "" : `  ${compact(row.title, MAX_PS_TITLE_CHARS)}`;
    return `${prefix}${row.id}${title}`;
  });
}

function formatAgentLine(worker: WorkerSnapshot): string | null {
  if (worker.harness === null && worker.model === null) return null;
  const head = worker.model !== null
    ? `${worker.harness ?? "?"} / ${worker.model}`
    : (worker.harness ?? "?");
  const meta = [
    ...(worker.effort !== null ? [`effort ${worker.effort}`] : []),
    ...(worker.mode !== null ? [`mode ${worker.mode}`] : []),
  ];
  return meta.length > 0 ? `${head} (${meta.join(", ")})` : head;
}

function formatContextLine(worker: WorkerSnapshot): string | null {
  const parts: string[] = [];
  if (worker.context !== null) {
    const pct = worker.context.pct === null ? "" : ` (${worker.context.pct}%)`;
    parts.push(`${formatTokens(worker.context.used)} / ${formatTokens(worker.context.size)}${pct}`);
  }
  if (worker.compactions > 0) {
    parts.push(`${worker.compactions} ${worker.compactions === 1 ? "compaction" : "compactions"}`);
  }
  if (worker.costUsd !== null && worker.costUsd > 0) {
    parts.push(`$${worker.costUsd.toFixed(2)}`);
  }
  if (worker.lastFrameAgoMs !== null) {
    parts.push(`last frame ${formatDuration(worker.lastFrameAgoMs)} ago`);
  }
  return parts.length > 0 ? parts.join(", ") : null;
}

function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}k`;
  return String(count);
}

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
}

/** PAUSE holds preflight (between iterations) and freezes open ask timeouts; an in-flight iteration keeps working until it finishes. */
function isActivelyPaused(paused: boolean, open: OpenIteration | null): boolean {
  return paused && (open === null || open.pending.length > 0);
}

function resolveWorkerState(
  alive: boolean,
  loopStatus: string,
  open: OpenIteration | null,
  paused: boolean,
): WorkerState {
  if (!alive) return loopStatus === "running" ? "dead" : "stopped";
  if (isActivelyPaused(paused, open)) return "paused";
  if (open === null) return "idle";
  if (open.pending.length > 0) return "waiting";
  if (open.rateLimitedUntil !== null) return "rate_limited";
  return "working";
}

function describeActivity(
  alive: boolean,
  loopStatus: string,
  haltReason: string | null,
  open: OpenIteration | null,
  pausedReason: string | null,
  finishedCount: number,
  transcript: LiveTranscriptInfo | null,
): string {
  if (!alive) return haltReason ? `${loopStatus}: ${haltReason}` : loopStatus;
  if (pausedReason !== null && isActivelyPaused(true, open)) return `paused (${pausedReason})`;
  if (open === null) return `between iterations (${finishedCount} finished)`;
  const ask = open.pending[0];
  if (ask !== undefined) {
    return `waiting on ${ask.kind} ${ask.id}${ask.overdue ? " (OVERDUE)" : ""}`;
  }
  if (open.rateLimitedUntil !== null) return `rate-limited until ${open.rateLimitedUntil}`;
  if (transcript?.activeTool) return `running ${transcript.activeTool}`;
  if (open.running.length > 0) return `background ${open.running[0]}`;
  if (transcript?.lastTool) return `last tool ${transcript.lastTool}`;
  if (transcript?.lastMessage) return `"${transcript.lastMessage}"`;
  return "starting session";
}

function countIterationCompactions(events: readonly JournalEvent[]): number {
  let start = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === "iteration_started") {
      start = i;
      break;
    }
  }
  if (start === -1) return 0;
  let count = 0;
  for (let i = start + 1; i < events.length; i++) {
    const event = events[i];
    if (event?.type !== "agent_signal") continue;
    const method = event["method"];
    const status = (event["params"] as { status?: unknown } | undefined)?.status;
    if (typeof method === "string" && method.toLowerCase().includes("compaction") && status === "completed") {
      count += 1;
    }
  }
  return count;
}

function findAutopilotCommandIndex(argv: readonly string[]): number {
  if (argv.length < 2) return -1;
  const bin = basename(argv[0] ?? "");
  if (isAutopilotEntry(argv[0] ?? "")) return 1;
  if (bin !== "node" && bin !== "nodejs") return -1;

  let index = 1;
  while (index < argv.length) {
    const token = argv[index] ?? "";
    if (!token.startsWith("-")) break;
    index += NODE_VALUE_FLAGS.has(token) ? 2 : 1;
  }
  const entry = argv[index] ?? "";
  if (!isAutopilotEntry(entry)) return -1;
  return index + 1 < argv.length ? index + 1 : -1;
}

function isAutopilotEntry(entry: string): boolean {
  const base = basename(entry);
  if (base === "autopilot" || base === "autopilot.js" || base === "autopilot.mjs") return true;
  return (base === "cli.js" || base === "cli.ts") && entry.includes("autopilot");
}

function dedupeLoops(loops: readonly DiscoveredLoop[]): DiscoveredLoop[] {
  const seen = new Set<string>();
  const out: DiscoveredLoop[] = [];
  for (const loop of loops) {
    const key = `${loop.repoRoot}\0${loop.runDirFlag ?? ""}\0${loop.workflowFlag ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(loop);
  }
  return out;
}

async function readTailText(path: string, maxTailBytes: number): Promise<{ text: string; truncated: boolean }> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    if (size === 0) return { text: "", truncated: false };
    const offset = Math.max(0, size - maxTailBytes);
    const length = size - offset;
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    const text = buffer.toString("utf8", 0, bytesRead);
    if (offset === 0) return { text, truncated: false };
    const firstNewline = text.indexOf("\n");
    return { text: firstNewline === -1 ? "" : text.slice(firstNewline + 1), truncated: true };
  } finally {
    await handle.close();
  }
}

function parseOuterFrame(line: string): { atMs: number; message: Record<string, unknown> } | null {
  try {
    const outer = JSON.parse(line) as { at?: unknown; line?: unknown };
    if (typeof outer.at !== "number" || typeof outer.line !== "string") return null;
    const message = JSON.parse(outer.line) as unknown;
    return typeof message === "object" && message !== null
      ? { atMs: outer.at, message: message as Record<string, unknown> }
      : null;
  } catch {
    return null;
  }
}

function hasRawTarget(update: Record<string, unknown>): boolean {
  return targetOf(update["rawInput"]) !== "";
}

function toolLabelOf(update: Record<string, unknown>): string | null {
  const title = firstText(update["title"], update["name"], update["kind"]);
  const target = targetOf(update["rawInput"]);
  if (title !== null && target !== "") {
    return title.includes(target) ? compact(title, 96) : compact(`${title}: ${target}`, 96);
  }
  if (target !== "") return compact(target, 96);
  return title === null ? null : compact(title, 96);
}

function targetOf(rawInput: unknown): string {
  if (typeof rawInput !== "object" || rawInput === null) return "";
  const input = rawInput as Record<string, unknown>;
  const raw = firstText(
    input["command"],
    input["cmd"],
    input["path"],
    input["file_path"],
    input["pattern"],
    input["query"],
    input["url"],
  );
  return raw === null ? "" : compact(raw, 80);
}

function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

function compact(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
}

function unquoteSystemdValue(value: string): string {
  const unwrapped = (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))
    ? value.slice(1, -1)
    : value;
  return unwrapped.replaceAll("%%", "%");
}

function splitShellWords(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i] ?? "";
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current !== "") tokens.push(current);
  return tokens;
}
