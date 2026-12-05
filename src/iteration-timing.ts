/** The waits and polls one iteration runs on; each agent profile sets its own, and the iteration engine reads them. */
export type IterationTiming = {
  /** Silence, in every frame, after which the orchestrator is told. */
  possiblyHungAfterMs: number;
  /** Silence threshold while a foreground shell command is open; defaults to `possiblyHungAfterMs`. */
  possiblyHungCommandAfterMs?: number;
  /** Silence after which the turn is cancelled, because nothing has ever been this quiet while working. */
  cancelAfterSilenceMs: number;
  /** How long a background command may outlive the turn that started it. */
  backgroundCeilingMs: number;
  /** How often the process table is asked whether a reported-running shell still has a process. */
  backgroundLivenessProbeMs: number;
  limitPollMs: number;
  /** How often a limit wait asks the probe whether the account is usable again. */
  limitProbeMs: number;
  limitMarginMs: number;
  /** How often silence is checked; a turn still open one check after its cancel is given up as crashed. */
  watchEveryMs: number;
};
