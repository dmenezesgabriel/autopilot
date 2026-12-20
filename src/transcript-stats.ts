import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { createGunzip } from "node:zlib";

/** Normalized token counts; `freshInputTokens` excludes cached reads across every harness. */
export type TokenCounts = {
  freshInputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
};

/** Usage folded from one session transcript for a single active model. */
export type TranscriptModelUsage = {
  prompts: number;
  promptsWithUsage: number;
  turnMs: number;
  tokens: TokenCounts;
  skills: Record<string, number>;
};

/** What one agent session's frame transcript (`acp-*.jsonl`) says about its cost, calls, usage and context pressure. */
export type TranscriptStats = {
  file: string;
  sessionId: string | null;
  /** Which harness wrote the transcript, from `agentInfo.name` or inferred from usage frames when absent. */
  agent: string | null;
  /** Claude reports a running cost in USD on every usage frame; the last positive one is the session's. */
  costUsd: number | null;
  /** Devin reports tokens per model call and no cost; each call is one usage frame, sent twice. */
  llmCalls: number;
  compactions: number;
  firstFrameMs: number | null;
  lastFrameMs: number | null;
  /** Prompts, turn duration, normalized token counts, and skill calls attributed to each active model. */
  byModel: Record<string, TranscriptModelUsage>;
};

const HARNESS_NAMES: Record<string, string> = {
  OpenCode: "opencode",
  "@agentclientprotocol/claude-agent-acp": "claude",
  affogato: "devin",
  "Antigravity ACP Server": "agy",
};

type Frame = { atMs: number; message: Record<string, unknown> };
type PendingPrompt = { startedMs: number; model: string };
type FoldState = {
  model: string;
  newSessionIds: Set<unknown>;
  seenCalls: Set<string>;
  skillCalls: Set<unknown>;
  pendingPrompts: Map<unknown, PendingPrompt>;
  deferredPromptTokens: Map<string, TokenCounts>;
};

const emptyTokens = (): TokenCounts => ({
  freshInputTokens: 0,
  outputTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  thoughtTokens: 0,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function addTokens(target: TokenCounts, delta: TokenCounts): void {
  target.freshInputTokens += delta.freshInputTokens;
  target.outputTokens += delta.outputTokens;
  target.cachedReadTokens += delta.cachedReadTokens;
  target.cachedWriteTokens += delta.cachedWriteTokens;
  target.thoughtTokens += delta.thoughtTokens;
}

function modelUsage(stats: TranscriptStats, model: string): TranscriptModelUsage {
  const existing = stats.byModel[model];
  if (existing !== undefined) return existing;
  const created: TranscriptModelUsage = {
    prompts: 0,
    promptsWithUsage: 0,
    turnMs: 0,
    tokens: emptyTokens(),
    skills: {},
  };
  stats.byModel[model] = created;
  return created;
}

function parseFrame(line: string): Frame | null {
  try {
    const outer = JSON.parse(line) as { at: number; line: string };
    return { atMs: outer.at, message: JSON.parse(outer.line) as Record<string, unknown> };
  } catch {
    return null;
  }
}

function sessionUpdateOf(message: Record<string, unknown>): Record<string, unknown> | null {
  if (message["method"] !== "session/update") return null;
  const params = message["params"];
  if (!isRecord(params)) return null;
  return isRecord(params["update"]) ? params["update"] : null;
}

function costOf(update: Record<string, unknown>): number | null {
  const cost = update["cost"];
  if (!isRecord(cost) || typeof cost["amount"] !== "number") return null;
  return cost["amount"] > 0 ? cost["amount"] : null;
}

/** Devin's usage frames carry the call's token counts under its own vendor key; Claude's carry a cost instead. */
function isDevinCall(update: Record<string, unknown>): boolean {
  const meta = update["_meta"];
  return isRecord(meta) && typeof meta["cognition.ai/inputTokens"] === "number";
}

function isCompactionDone(message: Record<string, unknown>): boolean {
  const method = message["method"];
  const params = message["params"];
  return typeof method === "string" && method.includes("compaction") && isRecord(params) && params["status"] === "completed";
}

/** Folds one transcript (raw `.jsonl` or gzipped `.jsonl.gz`). Frames are read as a stream: a long session is tens of megabytes. */
export async function readTranscript(path: string, file: string): Promise<TranscriptStats> {
  const stats: TranscriptStats = {
    file,
    sessionId: null,
    agent: null,
    costUsd: null,
    llmCalls: 0,
    compactions: 0,
    firstFrameMs: null,
    lastFrameMs: null,
    byModel: {},
  };
  const state: FoldState = {
    model: "default",
    newSessionIds: new Set<unknown>(),
    seenCalls: new Set<string>(),
    skillCalls: new Set<unknown>(),
    pendingPrompts: new Map<unknown, PendingPrompt>(),
    deferredPromptTokens: new Map<string, TokenCounts>(),
  };
  const input = openTranscriptStream(path);
  for await (const line of createInterface({ input })) {
    const frame = parseFrame(line);
    if (frame === null) continue;
    stats.firstFrameMs ??= frame.atMs;
    stats.lastFrameMs = frame.atMs;
    foldFrame(stats, frame, state);
  }
  finalizePromptTokens(stats, state.deferredPromptTokens);
  return stats;
}

/** Opens a raw `.jsonl` or gzipped `.jsonl.gz` transcript as a readable stream, forwarding read errors. */
export function openTranscriptStream(path: string): Readable {
  const source = createReadStream(path);
  if (!path.endsWith(".gz")) return source;
  const gunzip = createGunzip();
  source.on("error", (error) => gunzip.destroy(error));
  return source.pipe(gunzip);
}

/** Devin's prompt `result.usage` is only its last call; merge buffered prompt tokens only for non-Devin harnesses. */
function finalizePromptTokens(stats: TranscriptStats, deferred: Map<string, TokenCounts>): void {
  if (stats.agent === "devin") return;
  for (const [model, tokens] of deferred) {
    addTokens(modelUsage(stats, model).tokens, tokens);
  }
}

function foldSetup(stats: TranscriptStats, message: Record<string, unknown>, state: FoldState): void {
  if (message["method"] === "session/new") state.newSessionIds.add(message["id"]);
  const result = message["result"];
  if (isRecord(result) && isRecord(result["agentInfo"])) {
    const name = nonEmptyString(result["agentInfo"]["name"]);
    if (name !== null) stats.agent = HARNESS_NAMES[name] ?? name;
  }
  if (isRecord(result) && typeof result["sessionId"] === "string" && state.newSessionIds.has(message["id"])) {
    stats.sessionId ??= result["sessionId"];
  }
  const params = message["params"];
  if (message["method"] === "session/set_config_option" && isRecord(params) && params["configId"] === "model") {
    const value = nonEmptyString(params["value"]);
    if (value !== null) state.model = value;
  }
}

function foldPrompt(stats: TranscriptStats, { atMs, message }: Frame, state: FoldState): void {
  if (message["method"] === "session/prompt") {
    state.pendingPrompts.set(message["id"], { startedMs: atMs, model: state.model });
    modelUsage(stats, state.model).prompts += 1;
    return;
  }
  const result = message["result"];
  if (!isRecord(result) || !("stopReason" in result)) return;
  const started = state.pendingPrompts.get(message["id"]);
  if (started === undefined) return;
  state.pendingPrompts.delete(message["id"]);
  const bucket = modelUsage(stats, started.model);
  bucket.turnMs += Math.max(0, atMs - started.startedMs);
  const usage = result["usage"];
  if (!isRecord(usage)) return;
  bucket.promptsWithUsage += 1;
  const deferred = state.deferredPromptTokens.get(started.model) ?? emptyTokens();
  addTokens(deferred, {
    freshInputTokens: tokenInt(usage["inputTokens"]),
    outputTokens: tokenInt(usage["outputTokens"]),
    cachedReadTokens: tokenInt(usage["cachedReadTokens"]),
    cachedWriteTokens: tokenInt(usage["cachedWriteTokens"]),
    thoughtTokens: tokenInt(usage["thoughtTokens"]),
  });
  state.deferredPromptTokens.set(started.model, deferred);
}

function foldUsageUpdate(stats: TranscriptStats, atMs: number, update: Record<string, unknown>, state: FoldState): void {
  const cost = costOf(update);
  if (cost !== null) {
    stats.costUsd = cost;
    stats.agent ??= "claude";
  }
  const key = `${atMs}:${String(update["used"])}`;
  if (!isDevinCall(update) || state.seenCalls.has(key)) return;
  state.seenCalls.add(key);
  stats.llmCalls += 1;
  stats.agent ??= "devin";
  const meta = update["_meta"] as Record<string, unknown>;
  const rawInput = tokenInt(meta["cognition.ai/inputTokens"]);
  const cachedRead = tokenInt(meta["cognition.ai/cachedReadTokens"]);
  const output = tokenInt(meta["cognition.ai/outputTokens"]);
  addTokens(modelUsage(stats, state.model).tokens, {
    freshInputTokens: Math.max(0, rawInput - cachedRead),
    outputTokens: output,
    cachedReadTokens: cachedRead,
    cachedWriteTokens: 0,
    thoughtTokens: 0,
  });
}

/** Claude and Devin name the skill in `rawInput.skill`; opencode titles the call `skill` and names it in `rawInput.id` later. */
function foldSkill(stats: TranscriptStats, update: Record<string, unknown>, state: FoldState): void {
  const kind = update["sessionUpdate"];
  if (kind !== "tool_call" && kind !== "tool_call_update") return;
  const callId = update["toolCallId"];
  if (kind === "tool_call" && update["title"] === "skill") state.skillCalls.add(callId);
  const rawInput = isRecord(update["rawInput"]) ? update["rawInput"] : undefined;
  const name = nonEmptyString(rawInput?.["skill"]) ?? (state.skillCalls.has(callId) ? nonEmptyString(rawInput?.["id"]) : null);
  if (name === null) return;
  state.skillCalls.delete(callId);
  const skills = modelUsage(stats, state.model).skills;
  skills[name] = (skills[name] ?? 0) + 1;
}

function foldFrame(stats: TranscriptStats, frame: Frame, state: FoldState): void {
  foldSetup(stats, frame.message, state);
  foldPrompt(stats, frame, state);
  if (isCompactionDone(frame.message)) stats.compactions += 1;
  const update = sessionUpdateOf(frame.message);
  if (update === null) return;
  if (update["sessionUpdate"] === "usage_update") foldUsageUpdate(stats, frame.atMs, update, state);
  foldSkill(stats, update, state);
}

const CACHE_FILE = "transcript-stats.cache.json";
const CACHE_VERSION = 2;

type CachedEntry = { size: number; mtimeMs: number; stats: TranscriptStats };
type StatsCache = { version: number; entries: Record<string, CachedEntry> };

async function readCache(runDir: string): Promise<Record<string, CachedEntry>> {
  try {
    const raw = JSON.parse(await readFile(join(runDir, CACHE_FILE), "utf8")) as Partial<StatsCache>;
    if (raw.version !== CACHE_VERSION || typeof raw.entries !== "object" || raw.entries === null) return {};
    return raw.entries;
  } catch {
    return {};
  }
}

async function writeCache(runDir: string, entries: Record<string, CachedEntry>): Promise<void> {
  const target = join(runDir, CACHE_FILE);
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify({ version: CACHE_VERSION, entries } satisfies StatsCache));
    await rename(tmp, target);
  } catch {
    await rm(tmp, { force: true }).catch(() => undefined);
  }
}

function cachedStatsFor(entry: CachedEntry | undefined, file: string, size: number, mtimeMs: number): TranscriptStats | null {
  if (entry === undefined) return null;
  if (entry.size !== size || entry.mtimeMs !== mtimeMs) return null;
  return entry.stats?.file === file ? entry.stats : null;
}

/**
 * Every transcript in a run directory (raw or gzipped), by the session id its own frames name.
 * Finished transcripts are immutable, so parsed stats are cached in `transcript-stats.cache.json`
 * keyed by filename, byte size, and mtimeMs; an active or modified transcript misses and re-parses.
 */
export async function readTranscripts(runDir: string): Promise<Map<string, TranscriptStats>> {
  const bySession = new Map<string, TranscriptStats>();
  const names = new Set(await readdir(runDir));
  const files = [...names]
    .filter((name) => /^acp-.*\.jsonl(\.gz)?$/.test(name))
    .filter((name) => !name.endsWith(".gz") || !names.has(name.slice(0, -3)))
    .sort();
  const previous = await readCache(runDir);
  const next: Record<string, CachedEntry> = {};
  let dirty = false;
  for (const file of files) {
    const fullPath = join(runDir, file);
    const info = await stat(fullPath);
    const hit = cachedStatsFor(previous[file], file, info.size, info.mtimeMs);
    const stats = hit ?? (await readTranscript(fullPath, file));
    if (hit === null) dirty = true;
    next[file] = { size: info.size, mtimeMs: info.mtimeMs, stats };
    if (stats.sessionId !== null) bySession.set(stats.sessionId, stats);
  }
  if (Object.keys(previous).some((name) => !Object.hasOwn(next, name))) dirty = true;
  if (dirty) await writeCache(runDir, next);
  return bySession;
}
