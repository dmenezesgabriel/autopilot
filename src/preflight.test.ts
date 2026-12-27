import type { LoopEvent } from "./event-registry.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostAdmissionQueue } from "./host-queue.ts";
import {
  availableMemoryOf,
  hostBusyReason,
  leftoversIn,
  memoryStallOf,
  readHostReadings,
  readProcEntries,
  waitUntilReady,
  type HostReadings,
  type LeftoverPolicy,
  type PreflightDeps,
  type ProcEntry,
} from "./preflight.ts";
import { nextBacklogRow } from "./backlog-source.ts";

import { FakeClock } from "./testing/fake-mailbox.ts";
import { assertContains, assertPartial } from "./testing/assertions.ts";

const REPO = "/home/user/app";
const CALM: HostReadings = { load1: 2, cores: 8, memoryStallAvg60: 0 };
const MARKER = "← next";
const EMULATOR_POLICY: LeftoverPolicy = {
  rules: [{ match: /\b(qemu-system-\S+|emulator|uitest)\b/, alsoMatch: null }],
  wrappers: [],
};
const BACKLOG_WITH_NEXT =
  "| Milestone | Status |\n| `T-85` | big text | open ← next | [PRD](prd/x.md) | — |\n";

describe("hostBusyReason", () => {
  const LIMIT = 5;

  it("passes a host whose load fits the cores and whose memory stall is within the limit", () => {
    assert.equal(hostBusyReason(CALM, LIMIT), null);
    assert.equal(hostBusyReason({ ...CALM, load1: 8 }, LIMIT), null);
  });

  it("blocks on load above the core count", () => {
    assertContains(hostBusyReason({ ...CALM, load1: 18.7 }, LIMIT), "18.7 exceeds 8 cores");
  });

  it("lets a stall at or under the limit through, the noise a full swap makes", () => {
    assert.equal(hostBusyReason({ ...CALM, memoryStallAvg60: 0.03 }, LIMIT), null);
    assert.equal(hostBusyReason({ ...CALM, memoryStallAvg60: 5 }, LIMIT), null);
  });

  it("blocks a stall above the limit, naming the reading and the limit", () => {
    const reason = hostBusyReason({ ...CALM, memoryStallAvg60: 5.1 }, LIMIT);

    assertContains(reason, "memory 5.1%");
    assertContains(reason, "limit 5%");
  });

  it("holds on any stall when the limit is 0, as the check did before it was a setting", () => {
    assert.equal(hostBusyReason({ ...CALM, memoryStallAvg60: 0 }, 0), null);
    assertContains(hostBusyReason({ ...CALM, memoryStallAvg60: 0.01 }, 0), "memory 0.01%");
  });

  it("blocks when free disk space is below minFreeGb, and passes when above or disabled", () => {
    const GIB = 1024 ** 3;
    assert.equal(hostBusyReason({ ...CALM, freeBytes: 2.5 * GIB }, LIMIT, 1), null);
    assert.equal(hostBusyReason({ ...CALM, freeBytes: 0.5 * GIB }, LIMIT, 0), null);
    assert.equal(hostBusyReason({ ...CALM, freeBytes: null }, LIMIT, 1), null);
    const reason = hostBusyReason({ ...CALM, freeBytes: 0.42 * GIB }, LIMIT, 1);
    assertContains(reason, "0.42 GiB free on disk");
    assertContains(reason, "limit 1 GiB");

    const tmpReason = hostBusyReason({ ...CALM, freeBytes: 20 * GIB, tmpFreeBytes: 0.25 * GIB }, LIMIT, 1);
    assertContains(tmpReason, "0.25 GiB free on /tmp");
    assertContains(tmpReason, "limit 1 GiB");

    const ramReason = hostBusyReason({ ...CALM, tmpFreeBytes: 0.25 * GIB, tmpInMemory: true }, LIMIT, 1);
    assertContains(ramReason, "0.25 GiB free on /tmp, which is RAM");
  });
});

describe("host readings", () => {
  it("reads the memory stall from Linux's pressure text, and as none when there is no such file", () => {
    const text = "some avg10=0.00 avg60=2.50 avg300=1.00 total=123\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n";

    assert.equal(memoryStallOf(text), 2.5);
    assert.equal(memoryStallOf(null), 0);
    assert.equal(memoryStallOf("unexpected"), 0);
  });

  it("reads available memory from Linux's meminfo text, and as unknown when there is no such file or line", () => {
    assert.equal(availableMemoryOf("MemTotal:       32054272 kB\nMemAvailable:    4194304 kB\n"), 4 * 1024 ** 3);
    assert.equal(availableMemoryOf("MemTotal:       32054272 kB\n"), null);
    assert.equal(availableMemoryOf(null), null);
  });

  it("reads this host without throwing, on a kernel with or without pressure files", async () => {
    const readings = await readHostReadings();

    assert.ok(Number.isFinite(readings.load1) && readings.cores >= 1 && readings.memoryStallAvg60 >= 0);
    assert.ok(readings.freeBytes === null || (typeof readings.freeBytes === "number" && readings.freeBytes >= 0));
    assert.ok(Array.isArray(await readProcEntries()));
  });
});

describe("leftoversIn", () => {
  const entry = (cwd: string, cmdline: string): ProcEntry => ({
    pid: 10,
    cwd,
    cmdline,
  });

  it("finds an emulator or a UI-test run the repo's session left behind", () => {
    const left = leftoversIn(
      [
        entry(`${REPO}`, "qemu-system-x86_64 -avd test"),
        entry(`${REPO}/scripts`, "java -jar uitest.jar run flow.yaml"),
      ],
      REPO,
      EMULATOR_POLICY,
    );

    assert.equal(left.length, 2);
  });

  it("leaves a Gradle daemon alone, because an IDE the user has open owns one in this tree", () => {
    const left = leftoversIn([entry(REPO, "java GradleDaemon 9.0")], REPO, EMULATOR_POLICY);

    assert.deepEqual(left, []);
  });

  it("ignores other repos, sibling directories with the same prefix, and unrelated commands", () => {
    const left = leftoversIn(
      [
        entry("/home/user/other", "qemu-system-x86_64"),
        entry(`${REPO}-copy`, "qemu-system-x86_64"),
        entry(REPO, "zsh"),
      ],
      REPO,
      EMULATOR_POLICY,
    );

    assert.deepEqual(left, []);
  });
});

describe("leftoversIn with a second condition", () => {
  const BROWSER_POLICY: LeftoverPolicy = {
    rules: [{ match: /\b(chrome|chromium)\b/, alsoMatch: /--headless|ms-playwright/ }],
    wrappers: [],
  };
  const entry = (cmdline: string): ProcEntry => ({ pid: 7, cwd: REPO, cmdline });

  it("takes a headless or Playwright browser for a leftover", () => {
    const left = leftoversIn(
      [entry("chrome --headless=new about:blank"), entry("/cache/ms-playwright/chromium-1/chrome")],
      REPO,
      BROWSER_POLICY,
    );

    assert.equal(left.length, 2);
  });

  it("leaves the owner's desktop browser alone even when it shares the repo as its directory", () => {
    const left = leftoversIn(
      [entry("/opt/google/chrome/chrome https://example.com/oauth")],
      REPO,
      BROWSER_POLICY,
    );

    assert.deepEqual(left, []);
  });
});

const QUEUE_RULE = { program: "jobq", ignoreArgs: ["--status", "--lane"], hint: "`jobq cancel {{dir}}-{{pid}}` ends it" };

describe("leftoversIn with a wrapper rule", () => {
  const QUEUE_POLICY: LeftoverPolicy = { rules: [], wrappers: [QUEUE_RULE] };
  const entry = (cmdline: string): ProcEntry => ({ pid: 99873, cwd: REPO, cmdline });

  it("takes a queued or running job of the wrapper for a leftover", () => {
    const left = leftoversIn(
      [entry("bash /home/u/.local/bin/jobq ./gate.sh")],
      REPO,
      QUEUE_POLICY,
    );

    assert.equal(left.length, 1);
  });

  it("ignores a read-only wrapper command, and every wrapper when the workflow names none", () => {
    assert.deepEqual(
      leftoversIn([entry("bash /home/u/.local/bin/jobq --status")], REPO, QUEUE_POLICY),
      [],
    );
    assert.deepEqual(
      leftoversIn([entry("bash /home/u/.local/bin/jobq ./gate.sh")], REPO, EMULATOR_POLICY),
      [],
    );
  });
});

class FakeHost {
  readings: HostReadings = CALM;
  procs: ProcEntry[] = [];
  backlog = BACKLOG_WITH_NEXT;
  /** What reading the backlog does: a failure, until `unreadableFor` reads have failed. */
  unreadableFor = 0;
  reads = 0;
  leftover: LeftoverPolicy = EMULATOR_POLICY;
  checkHost = true;
  memoryStallPct = 5;
  minFreeGb = 1;
  stop = false;
  readonly events: LoopEvent[] = [];

  deps(clock: FakeClock): PreflightDeps {
    return {
      repoRoot: REPO,
      leftover: this.leftover,
      nextRow: async () => {
        this.reads += 1;
        if (this.reads <= this.unreadableFor) throw new Error("backlog command ended with exit 4: boom");
        return nextBacklogRow(this.backlog, MARKER);
      },
      checkHost: this.checkHost,
      memoryStallPct: this.memoryStallPct,
      minFreeGb: this.minFreeGb,
      readHost: async () => this.readings,
      readProcs: async () => this.procs,
      stopRequested: async () => this.stop,
      clock,
      emit: async (event) => {
        this.events.push(event);
      },
      recheckMs: 60_000,
      repeatReportMs: 10 * 60_000,
      stuckAfterMs: 30 * 60_000,
    };
  }
}

describe("waitUntilReady", () => {
  it("is ready at once on a calm host with a next row", async () => {
    const host = new FakeHost();

    assert.deepEqual(await waitUntilReady(host.deps(new FakeClock())), { kind: "ready", row: "T-85" });
    assert.deepEqual(host.events, []);
  });

  it("waits while the host is busy, says why once, and goes when it calms", async () => {
    const host = new FakeHost();
    host.readings = { ...CALM, load1: 18 };
    const clock = new FakeClock((now) => {
      if (now >= 180_000) host.readings = CALM;
    });

    const result = await waitUntilReady(host.deps(clock));

    assert.equal(result.kind, "ready");
    assert.equal(host.events.length, 1);
    assertPartial(host.events[0], { type: "preflight_wait" });
  });

  it("waits for a leftover dev server to exit instead of killing it", async () => {
    const host = new FakeHost();
    host.procs = [
      { pid: 42, cwd: REPO, cmdline: "qemu-system-x86_64 -avd test" },
    ];
    const clock = new FakeClock((now) => {
      if (now >= 120_000) host.procs = [];
    });

    assert.equal((await waitUntilReady(host.deps(clock))).kind, "ready");
    assertContains(String(host.events[0]?.["reason"]), "42 qemu-system-x86_64");
  });

  it("repeats its report every so often while still blocked", async () => {
    const host = new FakeHost();
    host.readings = { ...CALM, load1: 18 };
    const clock = new FakeClock((now) => {
      if (now >= 25 * 60_000) host.readings = CALM;
    });

    await waitUntilReady(host.deps(clock));

    assert.ok(
      host.events.length >= 3,
      `expected 3 or more events, saw ${host.events.length}`,
    );
  });

  it("wakes the orchestrator once when one cause holds a session back past the limit", async () => {
    const host = new FakeHost();
    host.procs = [{ pid: 42, cwd: REPO, cmdline: "qemu-system-x86_64 -avd test" }];
    const clock = new FakeClock((now) => {
      if (now >= 3 * 60 * 60_000) host.procs = [];
    });

    assert.equal((await waitUntilReady(host.deps(clock))).kind, "ready");

    const stuck = host.events.filter((event) => event.type === "preflight_stuck");
    assert.equal(stuck.length, 1, "said once for the cause, not once per recheck");
    assertPartial(stuck[0], { minutes: 30 });
    assertContains(String(stuck[0]?.["reason"]), "42 qemu-system-x86_64");
  });

  it("does not wake the orchestrator for a wait shorter than the limit", async () => {
    const host = new FakeHost();
    host.readings = { ...CALM, load1: 18 };
    const clock = new FakeClock((now) => {
      if (now >= 29 * 60_000) host.readings = CALM;
    });

    await waitUntilReady(host.deps(clock));

    assert.deepEqual(host.events.filter((event) => event.type === "preflight_stuck"), []);
  });

  it("counts the limit again for a new cause", async () => {
    const host = new FakeHost();
    host.readings = { ...CALM, load1: 18 };
    const clock = new FakeClock((now) => {
      if (now >= 20 * 60_000) host.readings = CALM;
      if (now >= 20 * 60_000) host.procs = [{ pid: 42, cwd: REPO, cmdline: "qemu-system-x86_64 -avd test" }];
      if (now >= 40 * 60_000) host.procs = [];
    });

    await waitUntilReady(host.deps(clock));

    assert.deepEqual(host.events.filter((event) => event.type === "preflight_stuck"), [], "20 minutes of load, then 20 of a leftover: neither held 30");
  });

  it("reports an empty backlog instead of starting a session", async () => {
    const host = new FakeHost();
    host.backlog = "| Items | shipped |\n";

    assert.deepEqual(await waitUntilReady(host.deps(new FakeClock())), { kind: "backlog_exhausted" });
  });

  it("stops when asked, even while blocked", async () => {
    const host = new FakeHost();
    host.readings = { ...CALM, load1: 18 };
    const clock = new FakeClock((now) => {
      if (now >= 120_000) host.stop = true;
    });

    assert.deepEqual(await waitUntilReady(host.deps(clock)), { kind: "stop" });
  });

  it("adds the wrapper rule's hint to the line naming the process", async () => {
    const host = new FakeHost();
    host.leftover = { rules: [], wrappers: [QUEUE_RULE] };
    host.procs = [{ pid: 99873, cwd: REPO, cmdline: "bash /home/u/.local/bin/jobq ./gate.sh" }];
    const clock = new FakeClock((now) => {
      if (now >= 60_000) host.procs = [];
    });

    await waitUntilReady(host.deps(clock));

    assertContains(String(host.events[0]?.["reason"]), "jobq cancel app-99873");
  });

  it("starts a session at once on a memory stall within the limit, and waits on one above it", async () => {
    const calm = new FakeHost();
    calm.readings = { ...CALM, memoryStallAvg60: 0.4 };
    assert.deepEqual(await waitUntilReady(calm.deps(new FakeClock())), { kind: "ready", row: "T-85" });
    assert.deepEqual(calm.events, []);

    const stalled = new FakeHost();
    stalled.readings = { ...CALM, memoryStallAvg60: 9 };
    await waitUntilReady(stalled.deps(new FakeClock((now) => {
      if (now >= 60_000) stalled.readings = CALM;
    })));
    assertContains(String(stalled.events[0]?.["reason"]), "memory 9%");
  });

  it("ignores a busy host when the repository turns the check off", async () => {
    const host = new FakeHost();
    host.readings = { ...CALM, load1: 99 };
    host.checkHost = false;

    assert.deepEqual(await waitUntilReady(host.deps(new FakeClock())), { kind: "ready", row: "T-85" });
    assert.deepEqual(host.events, []);
  });

  it("says a busy host once while its load moves, not once a minute", async () => {
    const host = new FakeHost();
    host.readings = { ...CALM, load1: 18 };
    const clock = new FakeClock((now) => {
      host.readings = { ...CALM, load1: 18 + (now / 60_000) * 0.1 };
      if (now >= 8 * 60_000) host.readings = CALM;
    });

    await waitUntilReady(host.deps(clock));

    assert.equal(host.events.length, 1);
  });

  it("reads the backlog once per check and hands the row it read to the caller, who does not read it again", async () => {
    const host = new FakeHost();

    const result = await waitUntilReady(host.deps(new FakeClock()));

    assert.deepEqual(result, { kind: "ready", row: "T-85" });
    assert.equal(host.reads, 1);
  });

  it("waits and says why once when the backlog cannot be read, and goes on when it can, never ending the loop", async () => {
    const host = new FakeHost();
    host.unreadableFor = 3;

    const result = await waitUntilReady(host.deps(new FakeClock()));

    assert.deepEqual(result, { kind: "ready", row: "T-85" });
    assert.equal(host.reads, 4);
    assert.equal(host.events.length, 1);
    assertContains(String(host.events[0]?.["reason"]), "the backlog could not be read: backlog command ended with exit 4: boom");
  });

  it("does not read an unreadable backlog as an exhausted one", async () => {
    const host = new FakeHost();
    host.unreadableFor = 1;

    const result = await waitUntilReady(host.deps(new FakeClock()));

    assert.notEqual(result.kind, "backlog_exhausted");
  });

  it("waits when free disk space drops below minFreeGb, reporting once while it fluctuates, and goes once space returns", async () => {
    const GIB = 1024 ** 3;
    const host = new FakeHost();
    host.readings = { ...CALM, freeBytes: 0.4 * GIB };
    const clock = new FakeClock((now) => {
      if (now >= 60_000 && now < 180_000) host.readings = { ...CALM, freeBytes: 0.35 * GIB };
      if (now >= 180_000) host.readings = { ...CALM, freeBytes: 2 * GIB };
    });

    const result = await waitUntilReady(host.deps(clock));

    assert.equal(result.kind, "ready");
    assert.equal(host.events.length, 1);
    assertContains(String(host.events[0]?.["reason"]), "0.40 GiB free on disk");
  });

  it("waits while available memory is below minAvailableGb, reporting once while it fluctuates, and goes once it returns", async () => {
    const GIB = 1024 ** 3;
    const host = new FakeHost();
    host.readings = { ...CALM, availableMemoryBytes: 1.09 * GIB };
    const clock = new FakeClock((now) => {
      if (now >= 60_000) host.readings = { ...CALM, availableMemoryBytes: 0.78 * GIB };
      if (now >= 180_000) host.readings = { ...CALM, availableMemoryBytes: 4 * GIB };
    });

    const result = await waitUntilReady({ ...host.deps(clock), minAvailableGb: 4 });

    assert.equal(result.kind, "ready");
    assert.equal(clock.now(), 180_000);
    assert.equal(host.events.length, 1);
    assertContains(String(host.events[0]?.["reason"]), "1.09 GiB of memory available (limit 4 GiB)");
  });

  it("starts whatever memory is available when the floor is 0 or the host does not report it", async () => {
    const host = new FakeHost();
    host.readings = { ...CALM, availableMemoryBytes: 1 };
    assert.equal((await waitUntilReady({ ...host.deps(new FakeClock()), minAvailableGb: 0 })).kind, "ready");

    host.readings = { ...CALM, availableMemoryBytes: null };
    assert.equal((await waitUntilReady({ ...host.deps(new FakeClock()), minAvailableGb: 4 })).kind, "ready");
    assert.deepEqual(host.events, []);
  });

  it("holds while paused without emitting preflight_stuck, and resumes cleanly once PAUSE is cleared", async () => {
    const host = new FakeHost();
    let paused = true;
    const clock = new FakeClock((now) => {
      if (now >= 2 * 60 * 60_000) paused = false;
    });
    const deps = {
      ...host.deps(clock),
      readPause: async () => (paused ? { reason: "re-plug tablet", at: "2026-12-06T00:00:00Z" } : null),
    };

    const result = await waitUntilReady(deps);

    assert.equal(result.kind, "ready");
    assert.equal(host.events.filter((e) => e.type === "preflight_stuck").length, 0);
    assertContains(String(host.events[0]?.["reason"]), "paused: re-plug tablet");
  });

  it("honors maxLoad (custom ceiling and 0 to disable load while keeping memory/disk active)", async () => {
    const busyLoad = { ...CALM, load1: 14, cores: 8 };
    assert.equal(hostBusyReason(busyLoad, 5, 1, 20), null);
    assertContains(hostBusyReason(busyLoad, 5, 1, 10) ?? "", "exceeds limit 10");
    assert.equal(hostBusyReason(busyLoad, 5, 1, 0), null);
    assertContains(hostBusyReason({ ...busyLoad, memoryStallAvg60: 12 }, 5, 1, 0) ?? "", "stalled for memory");
  });

  it("queues on hostQueue slots, bypasses host load when 0 sessions are active, and releases cleanly", async () => {
    const qDir = await mkdtemp(join(tmpdir(), "preflight-queue-"));
    try {
      const alive = new Set([1001, 1002]);
      let t = 1_000_000;
      const holder = new HostAdmissionQueue(
        { dir: qDir, slots: 1, priority: 1, maxWaitMinutes: 45 },
        "holder",
        { pid: 1001, now: () => t, isAlive: (p) => alive.has(p) },
      );
      const waiterQueue = new HostAdmissionQueue(
        { dir: qDir, slots: 1, priority: 2, maxWaitMinutes: 45 },
        "waiter",
        { pid: 1002, now: () => t, isAlive: (p) => alive.has(p) },
      );

      // With 0 active slots, high load alone does not starve the waiter (memory & disk are still calm).
      const host = new FakeHost();
      host.readings = { ...CALM, load1: 14, cores: 8 };
      const res0 = await waitUntilReady({ ...host.deps(new FakeClock()), hostQueue: waiterQueue });
      assert.equal(res0.kind, "ready");
      assert.ok(res0.slotLease !== undefined);
      await res0.slotLease.release();

      // With 1/1 slots busy, waiter blocks on host_queue with 5s rechecks until holder releases.
      const held = await holder.tryAcquire();
      assert.equal(held.kind, "acquired");
      host.readings = CALM;
      host.events.length = 0;
      let released = false;
      const clock = new FakeClock((now) => {
        t = 1_000_000 + now;
        if (now >= 10_000 && !released) {
          released = true;
          void held.lease.release();
        }
      });
      const res1 = await waitUntilReady({ ...host.deps(clock), hostQueue: waiterQueue });
      assert.equal(res1.kind, "ready");
      assertContains(String(host.events[0]?.["reason"]), "host queue: 1/1 slots busy");
      await res1.slotLease?.release();
    } finally {
      await rm(qDir, { recursive: true, force: true });
    }
  });

  it("withdraws its ticket while a leftover holds it, so a lower-priority waiter takes the free slot", async () => {
    const qDir = await mkdtemp(join(tmpdir(), "preflight-queue-"));
    try {
      const alive = new Set([2001, 2002, 2003]);
      const ports = (pid: number) => ({ pid, now: () => 1_000_000, isAlive: (p: number) => alive.has(p) });
      const config = { dir: qDir, slots: 1, maxWaitMinutes: 45 };
      const holder = new HostAdmissionQueue({ ...config, priority: 1 }, "holder", ports(2001));
      const top = new HostAdmissionQueue({ ...config, priority: 1 }, "top", ports(2002));
      const behind = new HostAdmissionQueue({ ...config, priority: 5 }, "behind", ports(2003));
      const held = await holder.tryAcquire();
      assert.equal(held.kind, "acquired");
      await top.tryAcquire();
      await held.lease.release();

      const host = new FakeHost();
      let procReads = 0;
      let behindKind = "";
      const deps: PreflightDeps = {
        ...host.deps(new FakeClock()),
        hostQueue: top,
        readProcs: async () => {
          procReads += 1;
          if (procReads === 1) return [{ pid: 77, cwd: REPO, cmdline: "qemu-system-x86_64" }];
          const attempt = await behind.tryAcquire();
          behindKind = attempt.kind;
          if (attempt.kind === "acquired") await attempt.lease.release();
          return [];
        },
      };

      const result = await waitUntilReady(deps);

      assert.equal(behindKind, "acquired");
      assert.equal(result.kind, "ready");
      await result.slotLease?.release();
    } finally {
      await rm(qDir, { recursive: true, force: true });
    }
  });

  it("admits one waiter, not every slot, past a high load that no session holds a slot for", async () => {
    const qDir = await mkdtemp(join(tmpdir(), "preflight-queue-"));
    try {
      const alive = new Set([3001, 3002]);
      const ports = (pid: number) => ({ pid, now: () => 1_000_000, isAlive: (p: number) => alive.has(p) });
      const config = { dir: qDir, slots: 4, priority: 1, maxWaitMinutes: 45 };
      const rival = new HostAdmissionQueue(config, "rival", ports(3001));
      const waiter = new HostAdmissionQueue(config, "waiter", ports(3002));
      const host = new FakeHost();
      host.readings = { ...CALM, load1: 14, cores: 8 };
      let rivalKind = "";
      const clock = new FakeClock((now) => {
        if (now >= 60_000) host.stop = true;
      });
      const deps: PreflightDeps = {
        ...host.deps(clock),
        hostQueue: waiter,
        // The rival read 0 busy slots too, and claims one between the waiter's count and its claim.
        readProcs: async () => {
          if (rivalKind === "") rivalKind = (await rival.tryAcquire()).kind;
          return [];
        },
      };

      const result = await waitUntilReady(deps);

      assert.equal(rivalKind, "acquired");
      assert.equal(result.kind, "stop");
    } finally {
      await rm(qDir, { recursive: true, force: true });
    }
  });

  it("waives an explicit max_load too when no session holds a slot", async () => {
    const qDir = await mkdtemp(join(tmpdir(), "preflight-queue-"));
    try {
      const queue = new HostAdmissionQueue(
        { dir: qDir, slots: 2, priority: 1, maxWaitMinutes: 45 },
        "solo",
        { pid: 4001, now: () => 1_000_000, isAlive: (p) => p === 4001 },
      );
      const host = new FakeHost();
      host.readings = { ...CALM, load1: 30, cores: 8 };

      const result = await waitUntilReady({ ...host.deps(new FakeClock()), hostQueue: queue, maxLoad: 24 });

      assert.equal(result.kind, "ready");
      await result.slotLease?.release();
    } finally {
      await rm(qDir, { recursive: true, force: true });
    }
  });
});
