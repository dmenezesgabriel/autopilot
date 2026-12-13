import { randomUUID } from "node:crypto";
import type { Clock } from "./clock.ts";
import type { LoopEvent } from "./event-registry.ts";
import { nodeProcfs, parseStat, type ProcfsIo } from "./proc-tree.ts";
import type { LeftoverRule } from "./workflow.ts";

/**
 * The environment variable that marks every process a session starts. A child inherits it, so a daemon
 * the agent's shell detached (`setsid`, `nohup ... &`) still carries it after its parent is gone, which
 * a parent-pid walk can no longer reach, and wherever it runs: the loop tracks its own processes and
 * needs nothing from the host to find them.
 */
export const SESSION_MARK = "AUTOPILOT_SESSION";

/** Setting `AUTOPILOT_KEEP_ALIVE=1` (or `true`) in a process's environment exempts it from session reaping. */
export const KEEP_ALIVE_ENV = "AUTOPILOT_KEEP_ALIVE";

/**
 * A fresh mark for one session's processes. It starts with the run directory, so a loop that starts on
 * that directory can find what an earlier loop's sessions left when that loop itself was killed.
 *
 * @example
 * newSessionMark("/repo/.run"); // "/repo/.run#3b241101-e2bb-4255-8caf-4136c566a962"
 */
export function newSessionMark(runDir: string): string {
  return `${runDirMarks(runDir)}${randomUUID()}`;
}

/** The start every mark of a run directory's sessions shares. */
export function runDirMarks(runDir: string): string {
  return `${runDir}#`;
}

/** A live process that carries a session's mark. */
export type MarkedProcess = { pid: number; ppid?: number; argv: string[]; keepAlive?: boolean };

/** Where the reaper finds and signals a session's processes; the real one reads /proc, a test supplies a fake. */
export interface SessionProcesses {
  /** The live processes whose mark starts with `prefix`; none where there is no /proc. */
  marked(prefix: string): Promise<MarkedProcess[]>;
  /** Signals one process; one that already ended is not an error. */
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
}

/** How long the session's processes get to end on their own, then how long a SIGTERM gets before SIGKILL. */
export type ReapTiming = { graceMs: number; termMs: number; pollMs: number };

/** Long enough for a session-end hook (closing browsers, say) to finish its own cleanup first. */
export const REAP_TIMING: ReapTiming = { graceMs: 30_000, termMs: 5_000, pollMs: 500 };

/** What an earlier, killed loop left has had its grace: it gets SIGTERM at once. */
export const STARTUP_REAP_TIMING: ReapTiming = { ...REAP_TIMING, graceMs: 0 };

export type ReapDeps = {
  processes: SessionProcesses;
  clock: Clock;
  timing: ReapTiming;
  emit(event: LoopEvent): Promise<void>;
  /** Command-line patterns exempted from reaping (shared host daemons such as adb or Gradle). */
  ignore?: readonly LeftoverRule[];
};

/**
 * Ends what a finished session left running: the processes whose mark starts with `prefix`, one
 * session's whole mark or, at a loop's start, {@link runDirMarks}. Ending only the agent orphans everything it started: a
 * detached emulator or browser daemon then holds the next session back for hours or, outside the repo,
 * runs unseen. Nothing of the session's is still wanted once it ended: the iteration already waited for
 * the background work it was told about. Its processes get a grace to end on their own, then SIGTERM,
 * then SIGKILL, and what was stopped is journaled.
 *
 * @example
 * await reapSession(mark, { processes: new ProcfsSessionProcesses(), clock: systemClock, timing: REAP_TIMING, emit });
 */
export async function reapSession(prefix: string, deps: ReapDeps): Promise<void> {
  const left = await outlasting(prefix, deps, deps.timing.graceMs);
  if (left.length === 0) return;
  for (const leftover of left) deps.processes.signal(leftover.pid, "SIGTERM");
  const stubborn = await outlasting(prefix, deps, deps.timing.termMs);
  for (const leftover of stubborn) deps.processes.signal(leftover.pid, "SIGKILL");
  await deps.emit({
    type: "session_leftovers_stopped",
    processes: left.map(describeLeftover),
    killed: stubborn.map((leftover) => leftover.pid),
  });
}

/** A leftover as the journal names it: its pid and the start of its command line. */
function describeLeftover({ pid, argv }: MarkedProcess): string {
  return `${pid} ${commandLineOf(argv)}`;
}

/** A process's command line as the journal carries it: enough to recognize it, short enough for a journal line. */
export function commandLineOf(argv: string[]): string {
  return argv.join(" ").slice(0, 120);
}

function isSpared(process: MarkedProcess, ignore: readonly LeftoverRule[]): boolean {
  if (process.keepAlive === true) return true;
  if (ignore.length === 0) return false;
  const cmdline = process.argv.join(" ");
  return ignore.some((rule) => rule.match.test(cmdline) && (rule.alsoMatch?.test(cmdline) ?? true));
}

/** The session's processes still alive once none is left or `ms` has passed. */
async function outlasting(prefix: string, deps: ReapDeps, ms: number): Promise<MarkedProcess[]> {
  const ignore = deps.ignore ?? [];
  const deadline = deps.clock.now() + ms;
  for (;;) {
    const left = (await deps.processes.marked(prefix)).filter((entry) => !isSpared(entry, ignore));
    if (left.length === 0 || deps.clock.now() >= deadline) return left;
    await deps.clock.sleep(deps.timing.pollMs);
  }
}

/** A session's processes, read from /proc: those whose environment holds a matching mark. Without /proc there are none. */
export class ProcfsSessionProcesses implements SessionProcesses {
  constructor(
    private readonly fs: ProcfsIo = nodeProcfs,
    private readonly procRoot = "/proc",
  ) {}

  async marked(prefix: string): Promise<MarkedProcess[]> {
    const names = await this.procNames();
    const entry = `${SESSION_MARK}=${prefix}`;
    const read = await Promise.all(names.map((name) => this.read(Number(name), entry)));
    return read.filter((entry): entry is MarkedProcess => entry !== null);
  }

  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
    try {
      process.kill(pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  private async procNames(): Promise<string[]> {
    try {
      return (await this.fs.readdir(this.procRoot)).filter((name) => /^\d+$/.test(name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  // A process that ends between readdir and its reads, or belongs to another user, is not the session's.
  // During Linux execve(), /proc/<pid>/environ transiently returns 0 bytes while cmdline is non-empty
  // (measured 38/60 times under `setsid sleep`), so a single short retry catches it without slowing kernel threads.
  private async read(pid: number, markEntry: string): Promise<MarkedProcess | null> {
    try {
      let environ = await this.fs.readFile(`${this.procRoot}/${pid}/environ`);
      let cmdline: string | null = null;
      if (environ === "") {
        cmdline = await this.fs.readFile(`${this.procRoot}/${pid}/cmdline`);
        if (cmdline === "") return null;
        await new Promise((resolve) => setTimeout(resolve, 15));
        environ = await this.fs.readFile(`${this.procRoot}/${pid}/environ`);
      }
      const vars = environ.split("\0");
      if (!vars.some((variable) => variable.startsWith(markEntry))) return null;
      const keepAlive = vars.some((variable) => variable === `${KEEP_ALIVE_ENV}=1` || variable === `${KEEP_ALIVE_ENV}=true`);
      const [resolvedCmdline, stat] = await Promise.all([
        cmdline === null ? this.fs.readFile(`${this.procRoot}/${pid}/cmdline`) : Promise.resolve(cmdline),
        this.fs.readFile(`${this.procRoot}/${pid}/stat`).catch(() => ""),
      ]);
      const parsed = parseStat(stat);
      return {
        pid,
        ...(parsed === null ? {} : { ppid: parsed.ppid }),
        argv: resolvedCmdline.split("\0").filter((word) => word !== ""),
        ...(keepAlive ? { keepAlive: true } : {}),
      };
    } catch {
      return null;
    }
  }
}
