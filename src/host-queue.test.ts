import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";
import { HostAdmissionQueue, isTicketOverdue, type HostQueueConfig, type HostQueuePorts } from "./host-queue.ts";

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
    const base: Omit<HostQueueConfig, "priority"> = { dir: queueDir, slots: 2, maxWaitMinutes: 45 };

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

  it("admits higher-priority waiters first, then promotes overdue lower-priority repos regardless of priority scale", async () => {
    const alive = new Set([201, 202, 203]);
    let t = 10_000_000;
    const base: Omit<HostQueueConfig, "priority"> = { dir: queueDir, slots: 1, maxWaitMinutes: 45 };

    const holder = new HostAdmissionQueue({ ...base, priority: 10 }, "holder", makePorts(201, () => t, alive));
    const low = new HostAdmissionQueue({ ...base, priority: 60 }, "low-prio", makePorts(202, () => t, alive));
    const high = new HostAdmissionQueue({ ...base, priority: 20 }, "high-prio", makePorts(203, () => t, alive));

    const held = await holder.tryAcquire();
    assert.equal(held.kind, "acquired");

    // Both low (60) and high (20) enqueue at t=0: high ranks ahead of low.
    await low.tryAcquire();
    const highWait1 = await high.tryAcquire();
    const lowWait1 = await low.tryAcquire();
    assert.equal(lowWait1.kind, "waiting");
    assert.equal(highWait1.kind, "waiting");
    assert.equal(highWait1.rank, 1);
    assert.equal(lowWait1.rank, 2);

    // Advance 45 minutes: low (priority 60, overdue) beats a freshly arrived priority 20 waiter!
    await high.leave();
    t += 45 * 60_000;
    const freshHigh = new HostAdmissionQueue({ ...base, priority: 20 }, "fresh-high", makePorts(203, () => t, alive));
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

    const q = new HostAdmissionQueue({ dir: queueDir, slots: 1, priority: 5, maxWaitMinutes: 45 }, "live-repo", makePorts(301, () => t, alive));
    assert.equal(await q.countActiveSlots(), 0);
    const res = await q.tryAcquire();
    assert.equal(res.kind, "acquired");
    await res.lease.release();
  });

  it("orders by each ticket's own max_wait_minutes, so repos configured differently never both defer", async () => {
    const alive = new Set([401, 402, 403]);
    let t = 20_000_000;
    const holder = new HostAdmissionQueue({ dir: queueDir, slots: 1, priority: 1, maxWaitMinutes: 45 }, "holder", makePorts(401, () => t, alive));
    // `eager` would call `patient` overdue after 20 minutes; `patient` itself waits 60.
    const eager = new HostAdmissionQueue({ dir: queueDir, slots: 1, priority: 1, maxWaitMinutes: 20 }, "eager", makePorts(402, () => t, alive));
    const patient = new HostAdmissionQueue({ dir: queueDir, slots: 1, priority: 2, maxWaitMinutes: 60 }, "patient", makePorts(403, () => t, alive));

    const held = await holder.tryAcquire();
    assert.equal(held.kind, "acquired");
    await patient.tryAcquire();
    t += 30 * 60_000;
    await eager.tryAcquire();
    await held.lease.release();

    const results = [await eager.tryAcquire(), await patient.tryAcquire()];
    assert.deepEqual(results.map((r) => r.kind), ["acquired", "waiting"]);
    if (results[0]?.kind === "acquired") await results[0].lease.release();
    await patient.leave();
  });

  it("fills at most maxSlotsOverride slots on an attempt that passes one", async () => {
    const alive = new Set([501, 502]);
    const t = 30_000_000;
    const base: Omit<HostQueueConfig, "priority"> = { dir: queueDir, slots: 4, maxWaitMinutes: 45 };
    const first = new HostAdmissionQueue({ ...base, priority: 1 }, "first", makePorts(501, () => t, alive));
    const second = new HostAdmissionQueue({ ...base, priority: 1 }, "second", makePorts(502, () => t, alive));

    const a = await first.tryAcquire(1);
    const b = await second.tryAcquire(1);

    assert.equal(a.kind, "acquired");
    assert.equal(b.kind, "waiting");
    if (a.kind === "acquired") await a.lease.release();
    await second.leave();
  });

  it("keeps a withdrawn waiter's starvation clock, and lets waiters behind it take the slot meanwhile", async () => {
    const alive = new Set([601, 602, 603]);
    let t = 40_000_000;
    const base: Omit<HostQueueConfig, "priority"> = { dir: queueDir, slots: 1, maxWaitMinutes: 45 };
    const holder = new HostAdmissionQueue({ ...base, priority: 1 }, "holder", makePorts(601, () => t, alive));
    const top = new HostAdmissionQueue({ ...base, priority: 1 }, "top", makePorts(602, () => t, alive));
    const behind = new HostAdmissionQueue({ ...base, priority: 9 }, "behind", makePorts(603, () => t, alive));

    const held = await holder.tryAcquire();
    assert.equal(held.kind, "acquired");
    await top.tryAcquire();
    await top.withdraw();
    await held.lease.release();
    const taken = await behind.tryAcquire();
    assert.equal(taken.kind, "acquired");

    t += 50 * 60_000;
    const back = await top.tryAcquire();
    assert.equal(back.kind, "waiting");
    assert.equal(back.kind === "waiting" && back.overdue, true);
    if (taken.kind === "acquired") await taken.lease.release();
    await top.leave();
  });

  it("evaluates isTicketOverdue cleanly with maxWaitMinutes enabled or disabled", () => {
    const ticket = { queuedAtMs: 0 };
    assert.equal(isTicketOverdue(ticket, 44 * 60_000, 45), false);
    assert.equal(isTicketOverdue(ticket, 45 * 60_000, 45), true);
    assert.equal(isTicketOverdue(ticket, 120 * 60_000, 0), false);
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
      const q = new HostAdmissionQueue({ dir: qDir, slots: 2, priority: Number(prio), maxWaitMinutes: 45 }, repo);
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
      const q = new HostAdmissionQueue({ dir: process.argv[1], slots: 1, priority: 1, maxWaitMinutes: 45 }, "victim");
      const res = await q.tryAcquire();
      if (res.kind !== "acquired") process.exit(2);
      process.stdout.write("HELD\\n");
      setInterval(() => {}, 60_000); // a pending promise alone does not keep Node alive: the victim would exit by itself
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
      const survivor = new HostAdmissionQueue({ dir: killDir, slots: 1, priority: 2, maxWaitMinutes: 45 }, "survivor");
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
