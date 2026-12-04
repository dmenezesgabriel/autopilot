import { commandLineOf, type SessionProcesses } from "./session-reaper.ts";

/** Where the census reads a session's live processes; only the reading half of the reaper's table. */
export type MarkedProcessSource = Pick<SessionProcesses, "marked">;

/** One of the session's processes alive when a turn ended. */
export type TurnProcess = { pid: number; command: string; startedThisTurn: boolean };

/** Which of a session's processes a turn left running: read at the turn's start and again at its end. */
export interface TurnCensus {
  begin(): Promise<void>;
  end(): Promise<TurnProcess[]>;
}

/**
 * Records what a turn left running, to measure whether the loop can tell a job the agent walked away from
 * (40% of the orchestrator's hand-written replies, 2026-11-14 to 2026-12-03, told an agent that ended its
 * turn that its own job was still running) from the agent's long-lived helpers, which carry the same mark.
 * The test it records is "started during the turn": a helper is already running when the turn begins.
 *
 * @example
 * const census = new MarkedTurnCensus(new ProcfsSessionProcesses(), session.mark);
 * await census.begin(); await agent.prompt(blocks); await census.end();
 */
export class MarkedTurnCensus implements TurnCensus {
  private before = new Set<number>();

  constructor(
    private readonly processes: MarkedProcessSource,
    private readonly mark: string,
  ) {}

  async begin(): Promise<void> {
    const live = await this.processes.marked(this.mark);
    this.before = new Set(live.map((entry) => entry.pid));
  }

  async end(): Promise<TurnProcess[]> {
    const live = await this.processes.marked(this.mark);
    return live.map(({ pid, argv }) => ({ pid, command: commandLineOf(argv), startedThisTurn: !this.before.has(pid) }));
  }
}
