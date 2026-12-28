import type { LoopEvent } from "./event-registry.ts";
import { readdir, readFile, readlink, statfs } from "node:fs/promises";
import { cpus, loadavg, tmpdir } from "node:os";
import type { Clock } from "./clock.ts";
import { hintFor, isWrapper, type WrapperRule } from "./process-wrapper.ts";
import type { LeftoverRule } from "./workflow.ts";
import { messageOf } from "./error-message.ts";
import { describeQueueWait, type HostAdmissionQueue, type QueueSlotLease } from "./host-queue.ts";
import type { PauseState } from "./run-dir.ts";

export type HostReadings = {
  load1: number;
  cores: number;
  memoryStallAvg60: number;
  /** Bytes available to unprivileged processes on the run directory's filesystem; null when unreadable. */
  freeBytes?: number | null;
  /** Bytes available on the system temp directory (`/tmp`, often RAM tmpfs); null when unreadable. */
  tmpFreeBytes?: number | null;
  /** Whether that temp directory is a tmpfs, whose files occupy RAM and whose free space is not disk. */
  tmpInMemory?: boolean;
  /** Memory a new process can use without swapping (Linux's `MemAvailable`); null where the kernel does not report it. */
  availableMemoryBytes?: number | null;
};
export type ProcEntry = { pid: number; cwd: string; cmdline: string };

/** What counts as a process a finished session left behind, as the repository's config states it. */
export type LeftoverPolicy = { rules: LeftoverRule[]; wrappers: WrapperRule[] };

/**
 * Why a new session waits. The kind is stable while the cause holds and is what the loop compares to
 * decide whether to say it again; the reason is the journal text and carries the reading of the moment,
 * which changes every time it is read. Without the split a busy host, whose load reading moves every
 * minute, would be journaled once a minute for as long as it stayed busy.
 */
type Blocker = { kind: string; reason: string };

const GIB = 1024 ** 3;
/** `f_type` of a tmpfs, from linux/magic.h. */
const TMPFS_MAGIC = 0x01021994;

/**
 * Wait while load exceeds the cores, tasks stall for memory more than the limit allows, or free disk space
 * falls below the floor. The stall is the kernel's `some avg60`, and any stall at all would hold the loop on
 * the noise a full swap makes.
 */
function hostBusyBlocker(
  readings: HostReadings,
  memoryStallPct: number,
  minFreeGb = 0,
  maxLoad: number | null = null,
  skipLoadCheck = false,
): Blocker | null {
  if (!skipLoadCheck && loadExceeded(readings, maxLoad)) {
    const loadLimit = maxLoad === null ? readings.cores : maxLoad;
    const bound = maxLoad === null ? `${readings.cores} cores` : `limit ${loadLimit}`;
    return {
      kind: "host_load",
      reason: `1-minute load ${readings.load1} exceeds ${bound}`,
    };
  }
  if (readings.memoryStallAvg60 > memoryStallPct) {
    return {
      kind: "host_memory",
      reason: `tasks stalled for memory ${readings.memoryStallAvg60}% of the last minute (limit ${memoryStallPct}%)`,
    };
  }
  if (minFreeGb > 0 && readings.freeBytes !== undefined && readings.freeBytes !== null) {
    const freeGb = readings.freeBytes / GIB;
    if (freeGb < minFreeGb) {
      return {
        kind: "host_disk",
        reason: `only ${freeGb.toFixed(2)} GiB free on disk (limit ${minFreeGb} GiB); \`autopilot worktrees\` lists finished ones to remove`,
      };
    }
  }
  if (minFreeGb > 0 && readings.tmpFreeBytes !== undefined && readings.tmpFreeBytes !== null) {
    const tmpFreeGb = readings.tmpFreeBytes / GIB;
    if (tmpFreeGb < minFreeGb) {
      return {
        kind: "host_tmp_disk",
        reason: `only ${tmpFreeGb.toFixed(2)} GiB free on /tmp${readings.tmpInMemory ? ", which is RAM" : ""} (limit ${minFreeGb} GiB)`,
      };
    }
  }
  return null;
}

/** Whether free disk space is within twice the floor below which no session starts: time to make room before it does. */
export function isNearDiskFloor(freeBytes: number, minFreeGb: number): boolean {
  return minFreeGb > 0 && freeBytes < minFreeGb * 2 * GIB;
}

/**
 * Wait while too little memory is left for a session and what it starts. Stall alone sees the shortage only
 * once tasks already wait on it. Swap use is no signal: a full swap can hold pages nobody needs.
 */
function lowMemoryBlocker(readings: HostReadings, minAvailableGb: number): Blocker | null {
  if (readings.availableMemoryBytes === undefined || readings.availableMemoryBytes === null) return null;
  const availableGb = readings.availableMemoryBytes / GIB;
  if (availableGb >= minAvailableGb) return null;
  return {
    kind: "host_memory_available",
    reason: `only ${availableGb.toFixed(2)} GiB of memory available (limit ${minAvailableGb} GiB)`,
  };
}

function loadExceeded(readings: HostReadings, maxLoad: number | null): boolean {
  const loadLimit = maxLoad === null ? readings.cores : maxLoad;
  return loadLimit > 0 && readings.load1 > loadLimit;
}

export function hostBusyReason(
  readings: HostReadings,
  memoryStallPct: number,
  minFreeGb = 0,
  maxLoad: number | null = null,
  skipLoadCheck = false,
): string | null {
  return hostBusyBlocker(readings, memoryStallPct, minFreeGb, maxLoad, skipLoadCheck)?.reason ?? null;
}

/**
 * What a finished session left running in the repo: a process the workflow's rules name, or a wrapper
 * (a job queue's, say) around a job that is queued or running. The second is the one a name list cannot
 * see: a gate's first tiers are `tsc` and `eslint`, and its job outlives the session that started it.
 */
export function leftoversIn(
  entries: ProcEntry[],
  repoRoot: string,
  policy: LeftoverPolicy,
): ProcEntry[] {
  return entries.filter(
    (entry) =>
      (entry.cwd === repoRoot || entry.cwd.startsWith(`${repoRoot}/`)) &&
      isLeftover(entry.cmdline, policy),
  );
}

function isLeftover(cmdline: string, policy: LeftoverPolicy): boolean {
  if (policy.wrappers.some((rule) => isWrapper(cmdline, rule))) return true;
  return policy.rules.some(
    (rule) => rule.match.test(cmdline) && (rule.alsoMatch?.test(cmdline) ?? true),
  );
}

/**
 * The 1-minute load comes from `os.loadavg()`, which every Unix has. Memory stall is Linux's pressure
 * file and available memory its meminfo; a kernel without them (PSI off, some containers) or another OS
 * reads as no stall and unknown memory: a host the loop cannot read must not stop it, and
 * `preflight.host_check: false` turns the whole check off.
 */
export async function readHostReadings(diskPath: string = process.cwd()): Promise<HostReadings> {
  const [pressure, meminfo, fs, tmpFs] = await Promise.all([
    readFile("/proc/pressure/memory", "utf8").catch(() => null),
    readFile("/proc/meminfo", "utf8").catch(() => null),
    statfs(diskPath).catch(() => null),
    statfs(tmpdir()).catch(() => null),
  ]);
  const freeBytes = fs === null ? null : fs.bavail * fs.bsize;
  const tmpFreeBytes = tmpFs === null ? null : tmpFs.bavail * tmpFs.bsize;
  return {
    load1: loadavg()[0] ?? 0,
    cores: cpus().length,
    memoryStallAvg60: memoryStallOf(pressure),
    freeBytes,
    tmpFreeBytes,
    tmpInMemory: tmpFs?.type === TMPFS_MAGIC,
    availableMemoryBytes: availableMemoryOf(meminfo),
  };
}

/** The `some avg60` figure of a pressure file's text; null (no such file) and unreadable text are 0. */
export function memoryStallOf(pressure: string | null): number {
  const stall = /some avg10=\S+ avg60=([\d.]+)/.exec(pressure ?? "");
  return Number(stall?.[1] ?? 0);
}

/** `MemAvailable` of a meminfo file's text in bytes; null when there is no such file or line. */
export function availableMemoryOf(meminfo: string | null): number | null {
  const available = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo ?? "");
  return available === null ? null : Number(available[1]) * 1024;
}

/**
 * Every process with its working directory and command line, from `/proc`. Where there is no `/proc`
 * (not Linux) it finds none, so no leftover is ever seen there; the rest of preflight is unaffected.
 */
export async function readProcEntries(): Promise<ProcEntry[]> {
  const names = await readdir("/proc").catch(() => []);
  const pids = names.filter((name) => /^\d+$/.test(name));
  const entries = await Promise.all(pids.map(readProcEntry));
  return entries.filter((entry): entry is ProcEntry => entry !== null);
}

async function readProcEntry(pid: string): Promise<ProcEntry | null> {
  try {
    const cwd = await readlink(`/proc/${pid}/cwd`);
    const cmdline = (await readFile(`/proc/${pid}/cmdline`, "utf8"))
      .replaceAll("\0", " ")
      .trim();
    return { pid: Number(pid), cwd, cmdline };
  } catch {
    return null; // the process ended, or belongs to another user
  }
}

export type PreflightDeps = {
  repoRoot: string;
  leftover: LeftoverPolicy;
  /** The id of the row to work on next, or null when none is left; where it comes from is the workflow's business. */
  nextRow(): Promise<string | null>;
  /** Whether a busy host holds a new session back. */
  checkHost: boolean;
  /** 1-minute load ceiling; null uses CPU core count, 0 disables the load check while keeping memory/disk checks active. */
  maxLoad?: number | null;
  /** A memory stall above this share (%) of the last minute holds a session back; 0 holds on any. */
  memoryStallPct: number;
  /** Minimum free disk space in GiB before starting a session; 0 disables the disk check. */
  minFreeGb?: number;
  /** Minimum available memory in GiB before starting a session; 0 disables the memory floor. */
  minAvailableGb?: number;
  /** Optional host-wide priority queue & slot cap (`preflight.queue`). */
  hostQueue?: HostAdmissionQueue | null;
  readHost(): Promise<HostReadings>;
  readProcs(): Promise<ProcEntry[]>;
  stopRequested(): Promise<boolean>;
  /** Operator pause state; while set, preflight waits quietly without alerting `preflight_stuck`. */
  readPause?(): Promise<PauseState | null>;
  clock: Clock;
  emit(event: LoopEvent): Promise<void>;
  recheckMs: number;
  repeatReportMs: number;
  /** A wait on one cause this long wakes the orchestrator. */
  stuckAfterMs: number;
};

export type PreflightResult =
  /** A session may start, on the row preflight itself read: it is never read a second time. */
  | { kind: "ready"; row: string; slotLease?: QueueSlotLease }
  | { kind: "backlog_exhausted" }
  | { kind: "stop" };

type RowReading = { kind: "row"; row: string | null } | { kind: "unreadable"; blocker: Blocker };

/** The next row, or why it cannot be read: a source that fails holds the loop back and is reported, and never ends it. */
async function readRow(deps: PreflightDeps): Promise<RowReading> {
  try {
    return { kind: "row", row: await deps.nextRow() };
  } catch (error) {
    const message = messageOf(error);
    return { kind: "unreadable", blocker: { kind: "backlog_error", reason: `the backlog could not be read: ${message}` } };
  }
}

/**
 * Says why a session waits once per cause, again when the cause changes or goes stale, then sleeps one
 * recheck. A cause that holds past `stuckAfterMs` wakes the orchestrator, once: a wait is telemetry, and
 * a loop held for hours by something nobody ends would otherwise sit silent.
 */
const PAUSE_RECHECK_MS = 5_000;
const QUEUE_RECHECK_MS = 5_000;

function waitingReporter(deps: PreflightDeps): (blocker: Blocker, options?: { alertStuck?: boolean; sleepMs?: number }) => Promise<void> {
  let reportedKind = "";
  let reportedAt = -Infinity;
  let heldSince = deps.clock.now();
  let alerted = false;
  return async (blocker, options) => {
    const now = deps.clock.now();
    if (blocker.kind !== reportedKind) {
      heldSince = now;
      alerted = false;
    }
    if (blocker.kind !== reportedKind || now - reportedAt >= deps.repeatReportMs) {
      reportedKind = blocker.kind;
      reportedAt = now;
      await deps.emit({ type: "preflight_wait", reason: blocker.reason });
    }
    if ((options?.alertStuck ?? true) && !alerted && now - heldSince >= deps.stuckAfterMs) {
      alerted = true;
      await deps.emit({ type: "preflight_stuck", reason: blocker.reason, minutes: Math.round((now - heldSince) / 60_000) });
    }
    await deps.clock.sleep(options?.sleepMs ?? deps.recheckMs);
  };
}

/**
 * Holds the loop until a new session may start: a next backlog row exists, the host has room, and the
 * previous session left nothing the workflow names in the repo. It reports why it waits, never kills what
 * it did not start, and gives up only when the backlog is empty or a stop was asked for. A backlog source
 * that fails is a reason to wait, not to stop: the loop is never ended by reading a broken source as empty.
 */
export async function waitUntilReady(deps: PreflightDeps): Promise<PreflightResult> {
  const wait = waitingReporter(deps);
  const queue = deps.hostQueue ?? null;
  try {
    for (;;) {
      if (await deps.stopRequested()) {
        await queue?.leave();
        return { kind: "stop" };
      }
      const paused = (await deps.readPause?.()) ?? null;
      if (paused !== null) {
        await queue?.leave();
        const reason = paused.reason === null ? "paused by operator" : `paused: ${paused.reason}`;
        await wait({ kind: "paused", reason }, { alertStuck: false, sleepMs: Math.min(deps.recheckMs, PAUSE_RECHECK_MS) });
        continue;
      }
      const reading = await readRow(deps);
      if (reading.kind === "unreadable") {
        // A ticket left on disk while this loop cannot start would rank ahead of loops that can.
        await queue?.withdraw();
        await wait(reading.blocker);
        continue;
      }
      if (reading.row === null) {
        await queue?.leave();
        return { kind: "backlog_exhausted" };
      }
      const readings = deps.checkHost ? await deps.readHost() : null;
      const loadWaived = queue !== null && (await queue.countActiveSlots()) === 0;
      const blocker = await blockingReason(deps, readings, loadWaived);
      if (blocker !== null) {
        await queue?.withdraw();
        await wait(blocker);
        continue;
      }
      if (queue === null) return { kind: "ready", row: reading.row };
      // Waived load admits the first waiter only: every waiter read 0 busy slots, and all would start at once.
      const waivedLoadHigh = loadWaived && readings !== null && loadExceeded(readings, deps.maxLoad ?? null);
      const attempt = await queue.tryAcquire(waivedLoadHigh ? 1 : undefined);
      if (attempt.kind === "acquired") return { kind: "ready", row: reading.row, slotLease: attempt.lease };
      await wait(
        { kind: "host_queue", reason: describeQueueWait(attempt) },
        { alertStuck: false, sleepMs: Math.min(deps.recheckMs, QUEUE_RECHECK_MS) },
      );
    }
  } catch (error) {
    await queue?.leave();
    throw error;
  }
}

/** A wrapper is named with its rule's hint, such as the command that ends it: the loop waits, and only a person or the orchestrator stops it. */
function describeProcess(entry: ProcEntry, policy: LeftoverPolicy): string {
  const text = `${entry.pid} ${entry.cmdline.slice(0, 60)}`;
  const rule = policy.wrappers.find((candidate) => isWrapper(entry.cmdline, candidate));
  const hint = rule === undefined ? null : hintFor(rule, entry);
  return hint === null ? text : `${text} (${hint})`;
}

/** `readings` is null when the repository turned the host check off. */
async function blockingReason(
  deps: PreflightDeps,
  readings: HostReadings | null,
  skipLoadCheck: boolean,
): Promise<Blocker | null> {
  const busy =
    readings === null
      ? null
      : lowMemoryBlocker(readings, deps.minAvailableGb ?? 0) ??
        hostBusyBlocker(readings, deps.memoryStallPct, deps.minFreeGb ?? 0, deps.maxLoad ?? null, skipLoadCheck);
  if (busy) return busy;
  const left = leftoversIn(await deps.readProcs(), deps.repoRoot, deps.leftover);
  if (left.length === 0) return null;
  const described = left.map((entry) => describeProcess(entry, deps.leftover)).join("; ");
  return {
    // A new process, or one gone, is a new fact worth saying; its command line is not.
    kind: `leftover:${left.map((entry) => entry.pid).join(",")}`,
    reason: `leftover processes in the repo: ${described}`,
  };
}
