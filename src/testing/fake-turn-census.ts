import type { TurnCensus, TurnProcess } from "../turn-census.ts";

/** A census a test scripts: `running` is what each turn's end reports, `begun` counts the turns it was started for. */
export class FakeTurnCensus implements TurnCensus {
  running: TurnProcess[] = [];
  begun = 0;

  async begin(): Promise<void> {
    this.begun += 1;
  }

  async end(): Promise<TurnProcess[]> {
    return this.running;
  }
}
