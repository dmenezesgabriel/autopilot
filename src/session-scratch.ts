import { rm } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateDir } from "./private-dir.ts";

/** Environment variable naming the current session's on-disk ephemeral scratch directory. */
export const SCRATCH_ENV_VAR = "AUTOPILOT_SCRATCH";

/** Subdirectory inside `<run_dir>` holding the latest session's ephemeral scratch files. */
export const SCRATCH_DIR_NAME = "scratch";

/** Path to the repo's session-owned scratch directory (on disk inside gitignored `run_dir`, never RAM `/tmp`). */
export const scratchDirFor = (runDir: string): string => join(runDir, SCRATCH_DIR_NAME);

/**
 * Prepares a fresh, private on-disk scratch directory for a new session by wiping whatever the previous
 * session left behind and recreating `<run_dir>/scratch`. Rotating at session *start* (rather than session
 * end) leaves the just-ended session's screenshots and crash logs readable by the orchestrator while
 * bounding accumulation to at most one session forever — even after crashes, SIGKILL, or limit yields.
 *
 * `TMPDIR` is intentionally left untouched because deep repo paths plus socket filenames can exceed
 * Linux's 108-byte `sockaddr_un.sun_path` limit.
 */
export async function prepareSessionScratch(runDir: string): Promise<string> {
  const dir = scratchDirFor(runDir);
  await rm(dir, { recursive: true, force: true });
  await ensurePrivateDir(dir);
  return dir;
}
