import { randomBytes } from "node:crypto";
import { link, mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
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
  /** Wait minutes before a lower-priority waiter is promoted ahead of non-overdue waiters (FIFO); 0 disables. */
  maxWaitMinutes: number;
};

export type QueueTicket = {
  pid: number;
  repo: string;
  priority: number;
  queuedAtMs: number;
  token: string;
  /** Ticket owner's own starvation ceiling (minutes), so every process computes the same total order. */
  maxWaitMinutes?: number;
};

type SlotRecord = {
  pid: number;
  repo: string;
  acquiredAtMs: number;
  token: string;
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
      priority: number;
      overdue: boolean;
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
 * True when a ticket has waited at least `maxWaitMinutes` and is promoted ahead of non-overdue waiters
 * (in FIFO order), guaranteeing scale-independent anti-starvation regardless of priority spacing.
 */
export function isTicketOverdue(
  ticket: Pick<QueueTicket, "queuedAtMs" | "maxWaitMinutes">,
  nowMs: number,
  fallbackMaxWaitMinutes: number,
): boolean {
  const limit = ticket.maxWaitMinutes ?? fallbackMaxWaitMinutes;
  if (limit <= 0) return false;
  return Math.max(0, nowMs - ticket.queuedAtMs) >= limit * 60_000;
}

function compareTickets(a: QueueTicket, b: QueueTicket, nowMs: number, maxWaitMinutes: number): number {
  const overdueA = isTicketOverdue(a, nowMs, maxWaitMinutes);
  const overdueB = isTicketOverdue(b, nowMs, maxWaitMinutes);
  if (overdueA !== overdueB) return overdueA ? -1 : 1;
  if (overdueA && overdueB) {
    if (a.queuedAtMs !== b.queuedAtMs) return a.queuedAtMs - b.queuedAtMs;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.pid - b.pid;
  }
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.queuedAtMs !== b.queuedAtMs) return a.queuedAtMs - b.queuedAtMs;
  return a.pid - b.pid;
}

function makeToken(pid: number): string {
  return `${pid}-${randomBytes(6).toString("hex")}`;
}

/**
 * Daemonless, crash-safe host-wide priority queue with anti-starvation aging.
 *
 * Concurrency safety relies on three POSIX-atomic primitives (zero daemon, zero native addons):
 * 1. Slot leases are written whole to a temp file and linked into `slot-<n>.json` via `link(2)` (`EEXIST`),
 *    so a concurrent reader never observes a 0-byte or half-written slot file.
 * 2. Waiting tickets are written to a temp file and swapped into `ticket-<pid>.json` via `rename(2)`.
 * 3. Dead-PID scavenging claims an exclusive per-lease marker (`.reap-<token>` via `O_CREAT|O_EXCL`) before
 *    unlinking a dead file, eliminating ABA/TOCTOU races where two scavengers race to unlink a re-acquired slot.
 */
export class HostAdmissionQueue {
  private queuedAtMs: number | null = null;
  private ticketToken: string | null = null;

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
   *
   * `maxSlotsOverride` caps the slots this attempt may fill below `slots`: preflight passes `1` when it let a
   * waiter past a high load only because no session held a slot, so concurrent waiters admit one, not `slots`.
   */
  async tryAcquire(maxSlotsOverride?: number): Promise<QueueTryResult> {
    await mkdir(this.config.dir, { recursive: true, mode: 0o700 });
    const effectiveSlots =
      maxSlotsOverride === undefined
        ? this.config.slots
        : Math.max(0, Math.min(this.config.slots, maxSlotsOverride));
    const nowMs = this.ports.now();
    if (this.queuedAtMs === null) {
      this.queuedAtMs = nowMs;
      this.ticketToken = makeToken(this.ports.pid);
    }
    const mine: QueueTicket = {
      pid: this.ports.pid,
      repo: this.repo,
      priority: this.config.priority,
      queuedAtMs: this.queuedAtMs,
      token: this.ticketToken ?? makeToken(this.ports.pid),
      maxWaitMinutes: this.config.maxWaitMinutes,
    };
    await this.writeTicketAtomically(mine);

    const activeSlots = await this.scanLiveSlots();
    const tickets = await this.scanLiveTickets(mine);
    const ordered = [...tickets].sort((a, b) => compareTickets(a, b, nowMs, this.config.maxWaitMinutes));
    const ahead = ordered.findIndex((t) => t.pid === mine.pid);
    const rank = ahead === -1 ? ordered.length : ahead + 1;
    const freeSlots = Math.max(0, effectiveSlots - activeSlots.size);

    let busy = activeSlots.size;
    if (ahead !== -1 && ahead < freeSlots) {
      const lease = await this.claimFreeSlot(activeSlots, nowMs, effectiveSlots);
      if (lease !== null) {
        await this.leave();
        return { kind: "acquired", lease, activeSlots: activeSlots.size + 1 };
      }
      // Another loop linked the free slot between our scan and our claim: report what is held now.
      busy = (await this.scanLiveSlots()).size;
    }

    return {
      kind: "waiting",
      activeSlots: busy,
      slots: effectiveSlots,
      rank,
      waitingCount: ordered.length,
      priority: mine.priority,
      overdue: isTicketOverdue(mine, nowMs, this.config.maxWaitMinutes),
      waitedMs: Math.max(0, nowMs - mine.queuedAtMs),
    };
  }

  /**
   * Removes this loop's ticket while keeping its enqueue time. Preflight calls it while a blocker (busy host,
   * leftover, unreadable backlog) holds this loop, so its ticket does not hold a free slot back from waiters
   * ranked behind it; its starvation clock keeps running for when it queues again.
   */
  async withdraw(): Promise<void> {
    await rm(this.ticketPath(this.ports.pid), { force: true }).catch(() => undefined);
  }

  /** Removes this loop's waiting ticket and resets its enqueue timestamp (called on admission, stop, or pause, or when the backlog is empty). */
  async leave(): Promise<void> {
    this.queuedAtMs = null;
    this.ticketToken = null;
    await rm(this.ticketPath(this.ports.pid), { force: true }).catch(() => undefined);
  }

  private ticketPath(pid: number): string {
    return join(this.config.dir, `ticket-${pid}.json`);
  }

  private slotPath(slot: number): string {
    return join(this.config.dir, `slot-${slot}.json`);
  }

  private async writeTicketAtomically(ticket: QueueTicket): Promise<void> {
    const tmp = join(this.config.dir, `.tmp-ticket-${ticket.pid}-${randomBytes(4).toString("hex")}`);
    try {
      await writeFile(tmp, `${JSON.stringify(ticket)}\n`, { mode: 0o600 });
      await rename(tmp, this.ticketPath(ticket.pid));
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async scanLiveSlots(): Promise<Set<number>> {
    const entries = await readdir(this.config.dir).catch(() => []);
    const live = new Set<number>();
    for (const name of entries) {
      const match = SLOT_FILE.exec(name);
      if (match === null) continue;
      const slotNum = Number(match[1]);
      const fullPath = join(this.config.dir, name);
      const record = await this.readSlotRecord(fullPath);
      if (record === null) continue;
      if (this.ports.isAlive(record.pid)) {
        live.add(slotNum);
        continue;
      }
      await this.scavengeDeadFile(fullPath, `slot-${slotNum}-${record.token}`, async () => {
        const current = await this.readSlotRecord(fullPath);
        return current !== null && current.token === record.token && !this.ports.isAlive(current.pid);
      });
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
      if (ticket === null) continue;
      if (this.ports.isAlive(ticket.pid)) {
        if (ticket.pid === mine.pid) sawMine = true;
        tickets.push(ticket);
        continue;
      }
      await this.scavengeDeadFile(fullPath, `ticket-${ticket.pid}-${ticket.token}`, async () => {
        const current = await this.readTicket(fullPath);
        return current !== null && current.token === ticket.token && !this.ports.isAlive(current.pid);
      });
    }
    if (!sawMine) tickets.push(mine);
    return tickets;
  }

  /**
   * Claims an exclusive `.reap-<reapKey>` guard (`O_CREAT|O_EXCL`) before unlinking a dead file so two
   * concurrent scavengers can never unlink a slot/ticket that was already reclaimed by a new live process.
   */
  private async scavengeDeadFile(
    targetPath: string,
    reapKey: string,
    stillDead: () => Promise<boolean>,
  ): Promise<void> {
    const marker = join(this.config.dir, `.reap-${reapKey}`);
    let acquired = false;
    try {
      const handle = await open(marker, "wx", 0o600);
      acquired = true;
      await handle.close();
      if (await stillDead()) {
        await rm(targetPath, { force: true }).catch(() => undefined);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") return;
    } finally {
      if (acquired) await rm(marker, { force: true }).catch(() => undefined);
    }
  }

  private async claimFreeSlot(activeSlots: Set<number>, nowMs: number, slotLimit: number): Promise<QueueSlotLease | null> {
    const token = makeToken(this.ports.pid);
    const record: SlotRecord = { pid: this.ports.pid, repo: this.repo, acquiredAtMs: nowMs, token };
    const tmp = join(this.config.dir, `.tmp-slot-${token}`);
    try {
      await writeFile(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      for (let slot = 1; slot <= slotLimit; slot += 1) {
        if (activeSlots.has(slot)) continue;
        const path = this.slotPath(slot);
        try {
          await link(tmp, path);
          return {
            slot,
            path,
            release: async () => {
              const current = await this.readSlotRecord(path);
              if (current === null || current.token === token) {
                await rm(path, { force: true }).catch(() => undefined);
              }
            },
          };
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw error;
        }
      }
      return null;
    } finally {
      await rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  private async readSlotRecord(path: string): Promise<SlotRecord | null> {
    const raw = await readTextIfPresent(path);
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<SlotRecord>;
      if (typeof parsed.pid !== "number") return null;
      return {
        pid: parsed.pid,
        repo: typeof parsed.repo === "string" ? parsed.repo : "",
        acquiredAtMs: typeof parsed.acquiredAtMs === "number" ? parsed.acquiredAtMs : 0,
        token: typeof parsed.token === "string" ? parsed.token : `${parsed.pid}`,
      };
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
        token: typeof parsed.token === "string" ? parsed.token : `${parsed.pid}-${parsed.queuedAtMs}`,
        ...(typeof parsed.maxWaitMinutes === "number" ? { maxWaitMinutes: parsed.maxWaitMinutes } : {}),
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
  const status = state.overdue ? "promoted (overdue)" : `priority ${state.priority}`;
  return `host queue: ${state.activeSlots}/${state.slots} slots busy, rank ${state.rank}/${state.waitingCount} (${status}${waited})`;
}
