import type { LoopEvent } from "./event-registry.ts";

export type SignalJournalDeps = {
  on(signal: NodeJS.Signals, handler: () => void): void;
  emit(event: LoopEvent): Promise<void>;
  /** Optional graceful teardown (stop active session, reap children, drain hooks) before releasing locks. */
  cleanup?(): Promise<void>;
  /** Maximum milliseconds to wait for `cleanup()` before releasing locks and exiting (default 20_000). */
  cleanupTimeoutMs?: number;
  release(): Promise<void>;
  exit(code: number): void;
};

const SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
// Holds the longest teardown of a session: 5 s for its turn to end, 10 s for the agent to exit, 5 s for what it left.
const DEFAULT_CLEANUP_TIMEOUT_MS = 20_000;

/**
 * Waits for a teardown step, but no longer than `timeoutMs`; a step that fails counts as finished.
 *
 * @example
 * await runBounded(() => agent.endTurn(), 5_000);
 */
export async function runBounded(task: () => Promise<void>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      task().catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Writes the signal that ends the loop into the journal, runs bounded graceful teardown (stopping an
 * active session, reaping marked children, draining in-flight hooks), releases locks, and exits 0.
 * A second signal while shutting down force-exits immediately (code 130).
 */
export function journalSignals(deps: SignalJournalDeps): void {
  let shuttingDown = false;
  const timeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  for (const signal of SIGNALS) {
    deps.on(signal, () => {
      if (shuttingDown) {
        deps.exit(130);
        return;
      }
      shuttingDown = true;
      void deps
        .emit({ type: "loop_signalled", signal })
        .catch(() => undefined)
        .then(() => (deps.cleanup === undefined ? undefined : runBounded(deps.cleanup, timeoutMs)))
        .then(() => deps.release().catch(() => undefined))
        .finally(() => deps.exit(0));
    });
  }
}
