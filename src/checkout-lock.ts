import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { gitDirOf } from "./git-probe.ts";
import { readTextIfPresent } from "./optional-file.ts";

/** One checkout-level lock acquired in `<git-dir>/autopilot.lock`, released when the loop exits. */
export type CheckoutLockHandle = {
  /** Absolute lock path, or null when the target directory is not a git repository. */
  readonly path: string | null;
  release(): Promise<void>;
};

type LockHolder = { pid: number; runDir: string };

/**
 * Prevents two loops with different `--run-dir` values from driving the same git checkout at once, while
 * still allowing independent loops on separate linked worktrees (each worktree has its own `--git-dir`).
 * Uses exclusive `wx` creation to avoid TOCTOU races and reclaims stale locks left by crashed processes.
 */
export async function acquireCheckoutLock(
  repoRoot: string,
  runDir: string,
  pid: number,
  isAlive: (pid: number) => boolean,
): Promise<CheckoutLockHandle> {
  const gitDir = await gitDirOf(repoRoot);
  if (gitDir === null) return { path: null, release: async () => {} };
  const lockPath = join(gitDir, "autopilot.lock");
  const payload = JSON.stringify({ pid, runDir }) + "\n";

  if (!(await tryCreateExclusive(lockPath, payload))) {
    await assertNotHeldByLiveLoop(lockPath, pid, isAlive);
    await rm(lockPath, { force: true });
    if (!(await tryCreateExclusive(lockPath, payload))) {
      await assertNotHeldByLiveLoop(lockPath, pid, isAlive);
      throw new Error(`autopilot could not acquire checkout lock (${lockPath})`);
    }
  }

  return {
    path: lockPath,
    release: () => releaseIfOwner(lockPath, pid),
  };
}

async function tryCreateExclusive(path: string, content: string): Promise<boolean> {
  try {
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(content, "utf8");
    } finally {
      await handle.close();
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

async function assertNotHeldByLiveLoop(
  lockPath: string,
  pid: number,
  isAlive: (pid: number) => boolean,
): Promise<void> {
  const holder = parseHolder(await readTextIfPresent(lockPath));
  if (holder !== null && holder.pid !== pid && isAlive(holder.pid)) {
    throw new Error(
      `autopilot already runs here as pid ${holder.pid} (checkout lock: ${lockPath}, run dir: ${holder.runDir})`,
    );
  }
}

async function releaseIfOwner(lockPath: string, pid: number): Promise<void> {
  const holder = parseHolder(await readTextIfPresent(lockPath));
  if (holder === null || holder.pid === pid) {
    await rm(lockPath, { force: true });
  }
}

function parseHolder(text: string | null): LockHolder | null {
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as { pid?: unknown; runDir?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return { pid: parsed.pid, runDir: typeof parsed.runDir === "string" ? parsed.runDir : "unknown" };
    }
    return null;
  } catch {
    return null;
  }
}
