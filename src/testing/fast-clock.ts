import { systemClock } from "../clock.ts";
import { REAP_TIMING, STARTUP_REAP_TIMING } from "../session-reaper.ts";

/**
 * A test-only clock for CLI processes started by `loop-harness.ts`, loaded with `--import`.
 *
 * Short waits and seconds-long waits spend less wall time, and a wait of a few seconds keeps a window
 * long enough for a test to read the journal while the loop is still in it. Only a wait of tens of
 * seconds moves `now()` ahead: those are the minute-scale rechecks and limit probes whose deadlines the
 * loop compares by instant, and no external process supplies a timestamp against them. The clock an
 * agent process reports (a rate-limit reset time) stays real, so a three-second reset is never already
 * past when the loop reads it.
 *
 * The reaper's grace and term bounds are shortened here instead of through the clock because its poll
 * loop advances real time; the unit tests pin the production values.
 */
const SHORT_CAP_MS = 10;
const OBSERVED_MIN_MS = 1_000;
const OBSERVED_MAX_MS = 20_000;
const OBSERVED_CAP_MS = 150;
const LONG_CAP_MS = 100;
const TICK_CAP_MS = 50;
const FAST_REAP = { graceMs: 500, termMs: 200, pollMs: 50 };

const realNow = Date.now.bind(Date);
let aheadMs = 0;

function realDelayOf(ms: number): number {
  if (ms >= OBSERVED_MIN_MS && ms <= OBSERVED_MAX_MS) return Math.min(ms, OBSERVED_CAP_MS);
  if (ms > OBSERVED_MAX_MS) return Math.min(ms, LONG_CAP_MS);
  return Math.min(ms, SHORT_CAP_MS);
}

systemClock.now = () => realNow() + aheadMs;
systemClock.sleep = async (ms: number): Promise<void> => {
  const actual = realDelayOf(ms);
  const started = realNow();
  if (actual > 0) await new Promise((resolve) => setTimeout(resolve, actual));
  if (ms > OBSERVED_MAX_MS) aheadMs += ms - (realNow() - started);
};
systemClock.every = (ms: number, tick: () => void): (() => void) => {
  const timer = setInterval(tick, Math.min(ms, TICK_CAP_MS));
  return () => clearInterval(timer);
};

REAP_TIMING.graceMs = FAST_REAP.graceMs;
REAP_TIMING.termMs = FAST_REAP.termMs;
REAP_TIMING.pollMs = FAST_REAP.pollMs;
STARTUP_REAP_TIMING.graceMs = FAST_REAP.graceMs;
STARTUP_REAP_TIMING.termMs = FAST_REAP.termMs;
STARTUP_REAP_TIMING.pollMs = FAST_REAP.pollMs;
