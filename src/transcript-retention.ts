import { createReadStream, createWriteStream } from "node:fs";
import { readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

/** Raw transcripts kept uncompressed so recent small sessions remain directly greppable on disk. */
export const DEFAULT_KEEP_RAW_TRANSCRIPTS = 10;

/**
 * Finished transcripts at or above this size (10 MiB) are gzipped immediately even when within `keepRaw`.
 * `autopilot tail` and `autopilot report` stream `.jsonl.gz` natively, so keeping a multi-hundred-MB or
 * multi-GB finished transcript raw only wastes disk space (measured: 1.23 GB raw -> ~91 MB gzipped).
 */
export const DEFAULT_MAX_RAW_TRANSCRIPT_BYTES = 10 * 1024 * 1024;

const RAW_TRANSCRIPT = /^acp-.*\.jsonl$/;

/**
 * Losslessly gzips finished `acp-*.jsonl` transcripts that are either older than the newest `keepRaw` or
 * at least `maxRawBytes` in size, writing each `.gz` through a temporary file before removing the raw copy
 * so an interrupted run never loses a transcript. Returns how many files were compressed.
 */
export async function compressOldTranscripts(
  runDir: string,
  keepRaw = DEFAULT_KEEP_RAW_TRANSCRIPTS,
  maxRawBytes = DEFAULT_MAX_RAW_TRANSCRIPT_BYTES,
): Promise<number> {
  const names = await readdir(runDir).catch(() => null);
  if (names === null) return 0;
  const raw = names.filter((name) => RAW_TRANSCRIPT.test(name)).sort();
  const keepCount = Math.max(0, keepRaw);
  const cutoff = Math.max(0, raw.length - keepCount);
  let compressed = 0;
  for (const [index, name] of raw.entries()) {
    const fullPath = join(runDir, name);
    const shouldCompress = index < cutoff || (await isOversized(fullPath, maxRawBytes));
    if (!shouldCompress) continue;
    if (await compressOne(fullPath)) compressed += 1;
  }
  return compressed;
}

async function isOversized(path: string, maxRawBytes: number): Promise<boolean> {
  if (maxRawBytes <= 0) return true;
  const info = await stat(path).catch(() => null);
  return info !== null && info.size >= maxRawBytes;
}

async function compressOne(source: string): Promise<boolean> {
  const target = `${source}.gz`;
  const temp = `${target}.tmp`;
  try {
    await pipeline(createReadStream(source), createGzip({ level: 6 }), createWriteStream(temp));
    await rename(temp, target);
    await rm(source, { force: true });
    return true;
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
