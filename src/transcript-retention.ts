import { createReadStream, createWriteStream } from "node:fs";
import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

/** Raw transcripts kept uncompressed so recent sessions remain directly tail-able. */
export const DEFAULT_KEEP_RAW_TRANSCRIPTS = 10;

const RAW_TRANSCRIPT = /^acp-.*\.jsonl$/;

/**
 * Losslessly gzips finished `acp-*.jsonl` transcripts beyond the newest `keepRaw`, writing each `.gz`
 * through a temporary file before removing the raw copy so an interrupted run never loses a transcript.
 * Returns how many files were compressed.
 */
export async function compressOldTranscripts(
  runDir: string,
  keepRaw = DEFAULT_KEEP_RAW_TRANSCRIPTS,
): Promise<number> {
  const names = await readdir(runDir).catch(() => null);
  if (names === null) return 0;
  const raw = names.filter((name) => RAW_TRANSCRIPT.test(name)).sort();
  const older = raw.slice(0, Math.max(0, raw.length - Math.max(0, keepRaw)));
  let compressed = 0;
  for (const name of older) {
    if (await compressOne(join(runDir, name))) compressed += 1;
  }
  return compressed;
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
