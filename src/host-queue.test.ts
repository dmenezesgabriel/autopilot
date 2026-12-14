import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HostAdmissionQueue, effectivePriorityOf, type HostQueueConfig, type HostQueuePorts } from "./host-queue.ts";

const HOST_QUEUE_MODULE = join(dirname(fileURLToPath(import.meta.url)), "host-queue.ts");

let queueDir = "";

beforeEach(async () => {
  queueDir = await mkdtemp(join(tmpdir(), "host-queue-"));
});

afterEach(async () => {
  await rm(queueDir, { recursive: true, force: true });
});

function makePorts(pid: number, now: () => number, alivePids: Set<number>): HostQueuePorts {
  return {
    pid,
    now,
    isAlive: (candidate) => alivePids.has(candidate),
  };
}

describe("HostAdmissionQueue", () => {
  it("admits up to slots concurrent sessions and holds extra waiters until a lease is released", async () => {
    const alive = new Set([101, 102, 103]);
    let t = 1_000_000;
    const base: Omit<HostQueueConfig, "priority"> = { dir: queueDir, slots: 2, agingMinutes: 15 };

    const q1 = new HostAdmissionQueue({ ...base, priority: 1 }, "repo-a", makePorts(101, () => t, alive));
    const q2 = new HostAdmissionQueue({ ...base, priority: 2 }, "repo-b", makePorts(102, () => t, alive));
    const q3 = new HostAdmissionQueue({ ...base, priority: 3 }, "repo-c", makePorts(103, () => t, alive));

    const r1 = await q1.tryAcquire();
    const r2 = await q2.tryAcquire();
    const r3 = await q3.tryAcquire();

    assert.equal(r1.kind, "acquired");
    assert.equal(r2.kind, "acquired");
    assert.equal(r3.kind, "waiting");
    assert.equal(r3.activeSlots, 2);
    assert.equal(r3.rank, 1);

    await r1.lease.release();
    const r3After = await q3.tryAcquire();
    assert.equal(r3After.kind, "acquired");
    await r2.lease.release();
    await r3After.lease.release();
  });

  it("admits higher-priority waiters first, then boosts long-waiting lower-priority repos via aging", async () => {
    const alive = new Set([201, 202, 203]);
    let t = 10_000_000;
    const base: Omit<HostQueueConfig, "priority"> = { dir: queueDir, slots: 1, agingMinutes: 15 };

    const holder = new HostAdmissionQueue({ ...base, priority: 1 }, "holder", makePorts(201, () => t, alive));
    const low = new HostAdmissionQueue({ ...base, priority: 4 }, "low-prio", makePorts(202, () => t, alive));
    const high = new HostAdmissionQueue({ ...base, priority: 2 }, "high-prio", makePorts(203, () => t, alive));

    const held = await holder.tryAcquire();
    assert.equal(held.kind, "acquired");

    // Both low and high enqueue at t=0: high (priority 2) ranks ahead of low (priority 4).
    await low.tryAcquire();
    const highWait1 = await high.tryAcquire();
    const lowWait1 = await low.tryAcquire();
    assert.equal(lowWait1.kind, "waiting");
    assert.equal(highWait1.kind, "waiting");
    assert.equal(highWait1.rank, 1);
    assert.equal(lowWait1.rank, 2);

    // Advance 45 minutes: low (priority 4 -> effective 1) now beats a freshly arrived priority 2 waiter!
    await high.leave();
    t += 45 * 60_000;
    const freshHigh = new HostAdmissionQueue({ ...base, priority: 2 }, "fresh-high", makePorts(203, () => t, alive));
    await freshHigh.tryAcquire();
    await held.lease.release();

    const freshAttempt = await freshHigh.tryAcquire();
    assert.equal(freshAttempt.kind, "waiting");
    assert.equal(freshAttempt.rank, 2);

    const lowAttempt = await low.tryAcquire();
    assert.equal(lowAttempt.kind, "acquired");
    await lowAttempt.lease.release();
    await freshHigh.leave();
  });

  it("scavenges stale slot and ticket files left behind by crashed PIDs", async () => {
    const alive = new Set([301]);
    const t = 5_000_000;
    await writeFile(join(queueDir, "slot-1.json"), JSON.stringify({ pid: 999999, repo: "dead", acquiredAtMs: t - 10_000 }));
    await writeFile(join(queueDir, "ticket-888888.json"), JSON.stringify({ pid: 888888, repo: "dead-waiter", priority: 1, queuedAtMs: t - 60_000 }));

    const q = new HostAdmissionQueue({ dir: queueDir, slots: 1, priority: 5, agingMinutes: 15 }, "live-repo", makePorts(301, () => t, alive));
    assert.equal(await q.countActiveSlots(), 0);
    const res = await q.tryAcquire();
    assert.equal(res.kind, "acquired");
    await res.lease.release();
  });

  it("computes effectivePriorityOf cleanly with aging enabled or disabled", () => {
    const ticket = { pid: 1, repo: "r", priority: 5, queuedAtMs: 0 };
    assert.equal(effectivePriorityOf(ticket, 14 * 60_000, 15), 5);
    assert.equal(effectivePriorityOf(ticket, 15 * 60_000, 15), 4);
    assert.equal(effectivePriorityOf(ticket, 60 * 60_000, 15), 1);
    assert.equal(effectivePriorityOf(ticket, 60 * 60_000, 0), 5);
  });

  // Real multi-process OS concurrency regression: open("wx")+writeFile had a 0-byte visibility window
  // where a concurrent scanner deleted a live slot (reproduced 5/150 overlaps before switching to link(2) + .reap-<token>).
  it("enforces mutual exclusion under real multi-process contention and recovers immediately after SIGKILL", async () => {
    const stressDir = join(queueDir, "stress");
    const logFile = join(queueDir, "stress.log");
    const workerScript = `
      import { appendFileSync } from "node:fs";
      import { HostAdmissionQueue } from ${JSON.stringify(HOST_QUEUE_MODULE)};
      const [qDir, logPath, repo, prio] = process.argv.slice(1);
      const q = new HostAdmissionQueue({ dir: qDir, slots: 2, priority: Number(prio), agingMinutes: 15 }, repo);
      for (let i = 0; i < 10; i += 1) {
        let res = await q.tryAcquire();
        while (res.kind !== "acquired") {
          await new Promise((r) => setTimeout(r, 3));
          res = await q.tryAcquire();
        }
        appendFileSync(logPath, JSON.stringify({ op: "enter", pid: process.pid, slot: res.lease.slot }) + "\\n");
        await new Promise((r) => setTimeout(r, 8));
        appendFileSync(logPath, JSON.stringify({ op: "exit", pid: process.pid, slot: res.lease.slot }) + "\\n");
        await res.lease.release();
      }
    `;
    const workers = Array.from({ length: 6 }, (_, i) =>
      spawn(
        process.execPath,
        ["--experimental-transform-types", "--no-warnings", "-e", workerScript, stressDir, logFile, `repo-${i}`, String((i % 3) + 1)],
        { stdio: "ignore" },
      ),
    );
    await Promise.all(
      workers.map((child) => new Promise<void>((resolve, reject) => child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`)))))),
    );

    const events = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { op: "enter" | "exit"; pid: number; slot: number });
    let active = 0;
    let maxActive = 0;
    let slotOverlap = 0;
    const held = new Map<number, number>();
    for (const event of events) {
      if (event.op === "enter") {
        active += 1;
        if (active > maxActive) maxActive = active;
        if (held.has(event.slot)) slotOverlap += 1;
        held.set(event.slot, event.pid);
        continue;
      }
      active -= 1;
      held.delete(event.slot);
    }
    assert.equal(events.length, 120);
    assert.ok(maxActive <= 2, `expected maxActive <= 2, got ${maxActive}`);
    assert.equal(slotOverlap, 0);

    // Real SIGKILL crash recovery
    const killDir = join(queueDir, "kill");
    const victimScript = `
      import { HostAdmissionQueue } from ${JSON.stringify(HOST_QUEUE_MODULE)};
      const q = new HostAdmissionQueue({ dir: process.argv[1], slots: 1, priority: 1, agingMinutes: 15 }, "victim");
      const res = await q.tryAcquire();
      if (res.kind !== "acquired") process.exit(2);
      process.stdout.write("HELD\\n");
      await new Promise(() => {});
    `;
    const victim = spawn(
      process.execPath,
      ["--experimental-transform-types", "--no-warnings", "-e", victimScript, killDir],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    try {
      await new Promise<void>((resolve) => {
        victim.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString("utf8").includes("HELD")) resolve();
        });
      });
      const survivor = new HostAdmissionQueue({ dir: killDir, slots: 1, priority: 2, agingMinutes: 15 }, "survivor");
      assert.equal((await survivor.tryAcquire()).kind, "waiting");
      victim.kill("SIGKILL");
      await new Promise<void>((resolve) => victim.on("exit", () => resolve()));
      const recovered = await survivor.tryAcquire();
      assert.equal(recovered.kind, "acquired");
      await recovered.lease.release();
    } finally {
      if (victim.exitCode === null && victim.signalCode === null) victim.kill("SIGKILL");
    }
  });
});
