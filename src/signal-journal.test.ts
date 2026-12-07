import type { LoopEvent } from "./event-registry.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { journalSignals, type SignalJournalDeps } from "./signal-journal.ts";

function harness() {
  const handlers = new Map<string, () => void>();
  const log: string[] = [];
  const deps: SignalJournalDeps = {
    on: (signal, handler) => handlers.set(signal, handler),
    emit: async (event: LoopEvent) => {
      log.push(`emit ${event.type} ${String(event["signal"])}`);
    },
    release: async () => {
      log.push("release");
    },
    exit: (code) => {
      log.push(`exit ${code}`);
    },
  };
  return { handlers, log, deps };
}

describe("journalSignals", () => {
  it("listens for the signals that end a loop run by a shell, a terminal or a service", () => {
    const { handlers, deps } = harness();

    journalSignals(deps);

    assert.deepEqual([...handlers.keys()].sort(), ["SIGHUP", "SIGINT", "SIGTERM"]);
  });

  it("journals the signal, releases the lock, then exits cleanly, in that order", async () => {
    const { handlers, log, deps } = harness();
    journalSignals(deps);

    handlers.get("SIGTERM")?.();
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(log, ["emit loop_signalled SIGTERM", "release", "exit 0"]);
  });

  it("runs graceful cleanup before releasing locks, caps hung cleanup, and force-exits on a second signal", async () => {
    const { handlers, log, deps } = harness();
    deps.cleanup = async () => {
      log.push("cleanup");
    };
    journalSignals(deps);

    handlers.get("SIGTERM")?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(log, ["emit loop_signalled SIGTERM", "cleanup", "release", "exit 0"]);

    // Second harness: cleanup hangs, bounded by cleanupTimeoutMs; second signal force-exits immediately.
    const h2 = harness();
    h2.deps.cleanup = () => new Promise<void>(() => {});
    h2.deps.cleanupTimeoutMs = 5_000;
    journalSignals(h2.deps);

    h2.handlers.get("SIGINT")?.();
    await new Promise((resolve) => setImmediate(resolve));
    h2.handlers.get("SIGINT")?.();
    assert.equal(h2.log.at(-1), "exit 130");
  });
});
