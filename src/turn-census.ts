import { commandLineOf, type SessionProcesses } from "./session-reaper.ts";

/** Where the census reads a session's live processes; only the reading half of the reaper's table. */
export type MarkedProcessSource = Pick<SessionProcesses, "marked">;

/** One of the session's processes alive when a turn ended. */
export type TurnProcess = {
  pid: number;
  ppid: number | null;
  command: string;
  startedThisTurn: boolean;
  /**
   * Not running when the session's first turn began: started by one of its turns, this one or an earlier one.
   * A job outlives the turn that started it (replies r91 and r92 in one repository, 2026-12-10), and is still the session's work.
   */
  startedThisSession: boolean;
  /** True when the agent process is an ancestor; false for the agent itself or a reparented daemon. */
  descendant: boolean;
};

/** Which of a session's processes a turn left running: read at the turn's start and again at its end. */
export interface TurnCensus {
  begin(): Promise<void>;
  end(): Promise<TurnProcess[]>;
}

/**
 * The work the session left running under the agent's own tree: processes any of its turns started, excluding
 * a long-lived harness helper. Not only this turn's, because a job started in an earlier turn that is still
 * running is work the agent walked away from all the same.
 *
 * @example
 * startedDescendants([{ pid: 12, ppid: 10, command: "jobq gradlew", startedThisTurn: false, startedThisSession: true, descendant: true }]);
 * // => that job
 */
export function startedDescendants(
  processes: readonly TurnProcess[],
  ignore?: RegExp | null,
): TurnProcess[] {
  return processes.filter(
    (entry) => entry.startedThisSession && entry.descendant && !(ignore?.test(entry.command) ?? false),
  );
}

/**
 * Records what a turn left running, to measure whether the loop can tell a job the agent walked away from
 * (40% of the orchestrator's hand-written replies, 2026-11-14 to 2026-12-03, told an agent that ended its
 * turn that its own job was still running) from the agent's long-lived helpers and reparented daemons,
 * which carry the same mark.
 *
 * @example
 * const census = new MarkedTurnCensus(new ProcfsSessionProcesses(), session.mark, spawned.pid);
 * await census.begin(); await agent.prompt(blocks); await census.end();
 */
export class MarkedTurnCensus implements TurnCensus {
  private before = new Set<number>();
  /** What ran when the session's first turn began: the agent and the helpers it starts with the session. */
  private sessionBaseline: ReadonlySet<number> | null = null;

  constructor(
    private readonly processes: MarkedProcessSource,
    private readonly mark: string,
    private readonly agentPid?: number,
  ) {}

  async begin(): Promise<void> {
    const live = await this.processes.marked(this.mark);
    this.before = new Set(live.map((entry) => entry.pid));
    this.sessionBaseline ??= this.before;
  }

  async end(): Promise<TurnProcess[]> {
    const live = await this.processes.marked(this.mark);
    const parents = new Map(live.map((entry) => [entry.pid, entry.ppid ?? null]));
    return live.map(({ pid, ppid, argv }) => ({
      pid,
      ppid: ppid ?? null,
      command: commandLineOf(argv),
      startedThisTurn: !this.before.has(pid),
      startedThisSession: !(this.sessionBaseline?.has(pid) ?? false),
      descendant: isDescendant(pid, this.agentPid, parents),
    }));
  }
}

/** Walks parent pointers among the session's marked processes to see whether `pid` sits under `agentPid`. */
function isDescendant(pid: number, agentPid: number | undefined, parents: ReadonlyMap<number, number | null>): boolean {
  if (agentPid === undefined || pid === agentPid) return false;
  const seen = new Set<number>([pid]);
  let current = parents.get(pid) ?? null;
  while (current !== null) {
    if (current === agentPid) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    current = parents.get(current) ?? null;
  }
  return false;
}
