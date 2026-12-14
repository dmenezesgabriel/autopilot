import { mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTextIfPresent } from "./optional-file.ts";

/** Configuration for the daemonless, crash-safe host-wide session admission queue (`preflight.queue`). */
export type HostQueueConfig = {
  /** Shared host directory holding slot and ticket files. */
  dir: string;
  /** Maximum concurrent autopilot sessions host-wide; 0 disables queuing. */
  slots: number;
  /** Base priority rank for this repository (lower number = higher priority, e.g. 1 ahead of 2). */
  priority: number;
  /** Wait minutes per 1-point priority boost so lower-priority repos never starve; 0 disables aging. */
  agingMinutes: number;
};

export type QueueTicket = {
  pid: number;
  repo: string;
  priority: number;
  queuedAtMs: number;
};

export type QueueSlotLease = {
  slot: number;
  path: string;
  release(): Promise<void>;
};

export type QueueTryResult =
  | { kind: "acquired"; lease: QueueSlotLease; activeSlots: number }
  | {
      kind: "waiting";
      activeSlots: number;
      slots: number;
      rank: number;
      waitingCount: number;
      effectivePriority: number;
      waitedMs: number;
    };

export type HostQueuePorts = {
  pid: number;
  now(): number;
  isAlive(pid: number): boolean;
};

const SLOT_FILE = /^slot-(\d+)\.json$/;
const TICKET_FILE = /^ticket-(\d+)\.json$/;

/** Default host-wide queue directory under XDG_RUNTIME_DIR (or /tmp fallback). */
export function defaultHostQueueDir(): string {
  const runtime = process.env["XDG_RUNTIME_DIR"];
  if (runtime !== undefined && runtime !== "") return join(runtime, "autopilot-queue");
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return join(tmpdir(), `autopilot-queue-${uid}`);
}

/** Default OS PID liveness probe (treats EPERM as alive, ESRCH as dead). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export const defaultHostQueuePorts: HostQueuePorts = {
  pid: process.pid,
  now: () => Date.now(),
  isAlive: isPidAlive,
};

/**
 * Computes a ticket's current effective priority (lower = higher priority). Every `agingMinutes` waited
 * improves effective priority by 1 so no repository can starve indefinitely behind higher-priority repos.
 */
export function effectivePriorityOf(ticket: QueueTicket, nowMs: number, agingMinutes: number): number {
  if (agingMinutes <= 0) return ticket.priority;
  const waitedMs = Math.max(0, nowMs - ticket.queuedAtMs);
  const boost = Math.floor(waitedMs / (agingMinutes * 60_000));
  return ticket.priority - boost;
}

function compareTickets(a: QueueTicket, b: QueueTicket, nowMs: number, agingMinutes: number): number {
  const effA = effectivePriorityOf(a, nowMs, agingMinutes);
  const effB = effectivePriorityOf(b, nowMs, agingMinutes);
  if (effA !== effB) return effA - effB;
  if (a.queuedAtMs !== b.queuedAtMs) return a.queuedAtMs - b.queuedAtMs;
  return a.pid - b.pid;
}

/**
 * Daemonless, crash-safe host-wide priority queue with anti-starvation aging.
 *
 * Uses atomic `O_CREAT | O_EXCL` slot lease files (`slot-<n>.json`) and per-waiter ticket files
 * (`ticket-<pid>.json`) in a shared host directory. Stale files left by crashed or SIGKILL'd loops are
 * scavenged via PID liveness probes (`kill(pid, 0)`), so no daemon is needed and a dead loop never leaks
 * a slot or blocks the queue.
 */
export class HostAdmissionQueue {
  private queuedAtMs: number | null = null;

  constructor(
    private readonly config: HostQueueConfig,
    private readonly repo: string,
    private readonly ports: HostQueuePorts = defaultHostQueuePorts,
  ) {}

  /** Counts live active session slots without claiming one (scavenging dead PIDs first). */
  async countActiveSlots(): Promise<number> {
    if (this.config.slots <= 0) return 0;
    const active = await this.scanLiveSlots();
    return active.size;
  }

  /**
   * Registers this loop's waiting ticket (preserving its original enqueue timestamp across retries) and
   * acquires a free slot atomically if fewer higher-ranked waiters stand ahead of it than free slots exist.
   */
  async tryAcquire(): Promise<QueueTryResult> {
    await mkdir(this.config.dir, { recursive: true, mode: 0o700 });
    const nowMs = this.ports.now();
    if (this.queuedAtMs === null) this.queuedAtMs = nowMs;
    const mine: QueueTicket = {
      pid: this.ports.pid,
      repo: this.repo,
      priority: this.config.priority,
      queuedAtMs: this.queuedAtMs,
    };
    await this.writeTicket(mine);

    const activeSlots = await this.scanLiveSlots();
    const tickets = await this.scanLiveTickets(mine);
    const ordered = [...tickets].sort((a, b) => compareTickets(a, b, nowMs, this.config.agingMinutes));
    const ahead = ordered.findIndex((t) => t.pid === mine.pid);
    const rank = ahead === -1 ? ordered.length : ahead + 1;
    const freeSlots = Math.max(0, this.config.slots - activeSlots.size);

    if (ahead !== -1 && ahead < freeSlots) {
      const lease = await this.claimFreeSlot(activeSlots, nowMs);
      if (lease !== null) {
        await this.leave();
        return { kind: "acquired", lease, activeSlots: activeSlots.size + 1 };
      }
    }

    return {
      kind: "waiting",
      activeSlots: activeSlots.size,
      slots: this.config.slots,
      rank,
      waitingCount: ordered.length,
      effectivePriority: effectivePriorityOf(mine, nowMs, this.config.agingMinutes),
      waitedMs: Math.max(0, nowMs - mine.queuedAtMs),
    };
  }

  /** Removes this loop's waiting ticket and resets its enqueue timestamp (called on admission, stop, or pause). */
  async leave(): Promise<void> {
    this.queuedAtMs = null;
    await rm(this.ticketPath(this.ports.pid), { force: true }).catch(() => undefined);
  }

  private ticketPath(pid: number): string {
    return join(this.config.dir, `ticket-${pid}.json`);
  }

  private slotPath(slot: number): string {
    return join(this.config.dir, `slot-${slot}.json`);
  }

  private async writeTicket(ticket: QueueTicket): Promise<void> {
    await writeFile(this.ticketPath(ticket.pid), `${JSON.stringify(ticket)}\n`, { mode: 0o600 });
  }

  private async scanLiveSlots(): Promise<Set<number>> {
    const entries = await readdir(this.config.dir).catch(() => []);
    const live = new Set<number>();
    for (const name of entries) {
      const match = SLOT_FILE.exec(name);
      if (match === null) continue;
      const slotNum = Number(match[1]);
      const fullPath = join(this.config.dir, name);
      const pid = await this.readOwnerPid(fullPath);
      if (pid !== null && this.ports.isAlive(pid)) {
        live.add(slotNum);
        continue;
      }
      await rm(fullPath, { force: true }).catch(() => undefined);
    }
    return live;
  }

  private async scanLiveTickets(mine: QueueTicket): Promise<QueueTicket[]> {
    const entries = await readdir(this.config.dir).catch(() => []);
    const tickets: QueueTicket[] = [];
    let sawMine = false;
    for (const name of entries) {
      const match = TICKET_FILE.exec(name);
      if (match === null) continue;
      const fullPath = join(this.config.dir, name);
      const ticket = await this.readTicket(fullPath);
      if (ticket !== null && this.ports.isAlive(ticket.pid)) {
        if (ticket.pid === mine.pid) sawMine = true;
        tickets.push(ticket);
        continue;
      }
      await rm(fullPath, { force: true }).catch(() => undefined);
    }
    if (!sawMine) tickets.push(mine);
    return tickets;
  }

  private async claimFreeSlot(activeSlots: Set<number>, nowMs: number): Promise<QueueSlotLease | null> {
    const payload = `${JSON.stringify({ pid: this.ports.pid, repo: this.repo, acquiredAtMs: nowMs })}\n`;
    for (let slot = 1; slot <= this.config.slots; slot += 1) {
      if (activeSlots.has(slot)) continue;
      const path = this.slotPath(slot);
      try {
        const handle = await open(path, "wx", 0o600);
        try {
          await handle.writeFile(payload);
        } finally {
          await handle.close();
        }
        return {
          slot,
          path,
          release: async () => {
            await rm(path, { force: true }).catch(() => undefined);
          },
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
    }
    return null;
  }

  private async readOwnerPid(path: string): Promise<number | null> {
    const raw = await readTextIfPresent(path);
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      return typeof parsed.pid === "number" ? parsed.pid : null;
    } catch {
      return null;
    }
  }

  private async readTicket(path: string): Promise<QueueTicket | null> {
    const raw = await readTextIfPresent(path);
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<QueueTicket>;
      if (
        typeof parsed.pid !== "number" ||
        typeof parsed.repo !== "string" ||
        typeof parsed.priority !== "number" ||
        typeof parsed.queuedAtMs !== "number"
      ) {
        return null;
      }
      return {
        pid: parsed.pid,
        repo: parsed.repo,
        priority: parsed.priority,
        queuedAtMs: parsed.queuedAtMs,
      };
    } catch {
      return null;
    }
  }
}

/** Human-readable blocker text when a loop is waiting for a host-wide admission slot. */
export function describeQueueWait(state: Extract<QueueTryResult, { kind: "waiting" }>): string {
  const waitedMin = Math.round(state.waitedMs / 60_000);
  const waited = waitedMin > 0 ? `, waited ${waitedMin}m` : "";
  return `host queue: ${state.activeSlots}/${state.slots} slots busy, rank ${state.rank}/${state.waitingCount} (effective priority ${state.effectivePriority}${waited})`;
}
