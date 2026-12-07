import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { createGunzip } from "node:zlib";

/** What one agent session's frame transcript (`acp-*.jsonl`) says about its cost, calls and context pressure. */
export type TranscriptStats = {
  file: string;
  sessionId: string | null;
  /** Which agent the usage frames come from, for journals that predate `agent` on `session_started`. */
  agent: "claude" | "devin" | null;
  /** Claude reports a running cost in USD on every usage frame; the last one is the session's. */
  costUsd: number | null;
  /** Devin reports tokens per model call and no cost; each call is one usage frame, sent twice. */
  llmCalls: number;
  compactions: number;
  firstFrameMs: number | null;
  lastFrameMs: number | null;
};

type Frame = { atMs: number; message: Record<string, unknown> };

function parseFrame(line: string): Frame | null {
  try {
    const outer = JSON.parse(line) as { at: number; line: string };
    return { atMs: outer.at, message: JSON.parse(outer.line) as Record<string, unknown> };
  } catch {
    return null;
  }
}

function usageUpdate(message: Record<string, unknown>): Record<string, unknown> | null {
  if (message["method"] !== "session/update") return null;
  const params = message["params"] as { update?: Record<string, unknown> } | undefined;
  const update = params?.update;
  return update?.["sessionUpdate"] === "usage_update" ? update : null;
}

function costOf(update: Record<string, unknown>): number | null {
  const cost = update["cost"] as { amount?: unknown } | undefined;
  return typeof cost?.amount === "number" ? cost.amount : null;
}

/** Devin's usage frames carry the call's token counts under its own vendor key; Claude's carry a cost instead. */
function isDevinCall(update: Record<string, unknown>): boolean {
  const meta = update["_meta"] as Record<string, unknown> | undefined;
  return typeof meta?.["cognition.ai/inputTokens"] === "number";
}

function isCompactionDone(message: Record<string, unknown>): boolean {
  const method = message["method"];
  const params = message["params"] as { status?: unknown } | undefined;
  return typeof method === "string" && method.includes("compaction") && params?.status === "completed";
}

/** Folds one transcript (raw `.jsonl` or gzipped `.jsonl.gz`). Frames are read as a stream: a long session is tens of megabytes. */
export async function readTranscript(path: string, file: string): Promise<TranscriptStats> {
  const stats: TranscriptStats = {
    file, sessionId: null, agent: null, costUsd: null, llmCalls: 0, compactions: 0, firstFrameMs: null, lastFrameMs: null,
  };
  const newSessionIds = new Set<unknown>();
  const seenCalls = new Set<string>();
  const input = openTranscriptStream(path);
  for await (const line of createInterface({ input })) {
    const frame = parseFrame(line);
    if (frame === null) continue;
    stats.firstFrameMs ??= frame.atMs;
    stats.lastFrameMs = frame.atMs;
    foldFrame(stats, frame, newSessionIds, seenCalls);
  }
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

function foldFrame(
  stats: TranscriptStats,
  { atMs, message }: Frame,
  newSessionIds: Set<unknown>,
  seenCalls: Set<string>,
): void {
  if (message["method"] === "session/new") newSessionIds.add(message["id"]);
  const result = message["result"] as { sessionId?: unknown } | undefined;
  if (typeof result?.sessionId === "string" && newSessionIds.has(message["id"])) {
    stats.sessionId ??= result.sessionId;
  }
  if (isCompactionDone(message)) stats.compactions += 1;
  const update = usageUpdate(message);
  if (update === null) return;
  const cost = costOf(update);
  if (cost !== null) {
    stats.costUsd = cost;
    stats.agent = "claude";
  }
  const key = `${atMs}:${String(update["used"])}`;
  if (isDevinCall(update) && !seenCalls.has(key)) {
    seenCalls.add(key);
    stats.llmCalls += 1;
    stats.agent = "devin";
  }
}

const CACHE_FILE = "transcript-stats.cache.json";
const CACHE_VERSION = 1;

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
