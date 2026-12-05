import { sameChoice, type AgentChoice } from "./agent-choice.ts";
import type { RateLimitVerdict } from "./rate-limit.ts";

/**
 * What `limits.fallback` declares: the priority order of choices a session falls over through when a
 * usage limit's wait is too long to sleep out. Element 0 is the one the loop returns to at the first
 * iteration boundary after its mark expires; the next session start is the probe, and a rejected one
 * costs nothing but a re-mark.
 */
export type FallbackChain = {
  /** A wait no longer than this is slept off inside the session, which keeps its context; longer ones rotate. */
  minWaitMs: number;
  /** A limit that reports no reset time is re-probed this long after being marked. */
  retryAfterMs: number;
  /** Highest priority first. */
  chain: AgentChoice[];
};

/** `rotation.json`: when each limited element may be tried again, plus consecutive reset-less limit strikes. */
export type RotationState = {
  limited: Record<string, string>;
  /** Consecutive reset-less limits per choice; backs off `retry_after` exponentially until a turn succeeds. */
  strikes?: Record<string, number>;
};

const MAX_BACKOFF_MULTIPLIER = 16;

export type RotationPick =
  /** The session's choice is usable, or not a member of the chain: nothing to do. */
  | { kind: "keep" }
  /** A higher-priority element's mark expired, or this one is limited: run it next. */
  | { kind: "choose"; choice: AgentChoice }
  /** Every element is marked; sleep until the soonest may be tried again. */
  | { kind: "wait"; choice: AgentChoice; wakeAt: string };

const FILE_SHAPE = '{"limited": {"<chain element key>": "<ISO time>"}}';

/** A choice's key in `rotation.json`: the whole choice, so two models of one harness never share a mark. */
export function keyOf(choice: AgentChoice): string {
  return JSON.stringify([choice.agent, choice.model, choice.effort]);
}

export function indexInChain(chain: readonly AgentChoice[], choice: AgentChoice): number {
  return chain.findIndex((element) => sameChoice(element, choice));
}

/** Whether a limit verdict names no reset time of its own (so retry timing relies on `retry_after`). */
export function isResetless(limit: RateLimitVerdict): boolean {
  return limit.kind === "poll" || limit.kind === "monthly" || (limit.kind === "weekly" && limit.wakeAt === null);
}

/** Exponential backoff for consecutive reset-less limits: 1x, 2x, 4x, 8x, capped at 16x. */
export function backoffMs(baseMs: number, strikes: number): number {
  return baseMs * Math.min(MAX_BACKOFF_MULTIPLIER, 2 ** Math.max(0, strikes - 1));
}

/** When a limited choice may be tried again: its own reset time, else `retryAfterMs` from now. */
export function limitUntil(limit: RateLimitVerdict, now: Date, retryAfterMs: number): Date {
  if (limit.kind === "until") return limit.wakeAt;
  if (limit.kind === "weekly" && limit.wakeAt !== null) return limit.wakeAt;
  return new Date(now.getTime() + retryAfterMs);
}

/**
 * Whether the limit a session just hit ends the iteration so the next session runs elsewhere. Only a
 * choice that is a chain member rotates, so an operator override outside the chain behaves as it always
 * did; and only a wait that outruns `minWaitMs`, because a yield abandons the session's in-flight work
 * while a short wait is slept off keeping it. An unknown reset counts as `retryAfterMs` (backed off on
 * consecutive reset-less hits), so `retry_after_minutes` at or under `min_wait_minutes` makes poll,
 * monthly and reset-less weekly limits sleep-poll in-session instead of rotating.
 */
export function rotateAfterLimit(
  fb: FallbackChain,
  current: AgentChoice,
  limit: RateLimitVerdict,
  now: Date,
  strikes = 1,
): { until: Date } | null {
  if (indexInChain(fb.chain, current) === -1) return null;
  const retryMs = isResetless(limit) ? backoffMs(fb.retryAfterMs, strikes) : fb.retryAfterMs;
  const until = limitUntil(limit, now, retryMs);
  if (until.getTime() - now.getTime() <= fb.minWaitMs) return null;
  return { until };
}

export function markLimited(state: RotationState, choice: AgentChoice, until: Date): void {
  state.limited[keyOf(choice)] = until.toISOString();
}

/** Increments consecutive reset-less limit strikes for `choice` and returns the new count. */
export function recordResetlessStrike(state: RotationState, choice: AgentChoice): number {
  state.strikes ??= {};
  const key = keyOf(choice);
  const next = (state.strikes[key] ?? 0) + 1;
  state.strikes[key] = next;
  return next;
}

/** Clears consecutive reset-less limit strikes for `choice`; returns true when any were cleared. */
export function clearStrikes(state: RotationState, choice: AgentChoice): boolean {
  const key = keyOf(choice);
  if (state.strikes === undefined || !(key in state.strikes)) return false;
  delete state.strikes[key];
  if (Object.keys(state.strikes).length === 0) delete state.strikes;
  return true;
}

function usableAt(limited: Record<string, string>, element: AgentChoice): Date | null {
  const until = limited[keyOf(element)];
  return until === undefined ? null : new Date(until);
}

/** Whether a chain element may be tried: never marked, or its mark has expired. */
function isFree(limited: Record<string, string>, element: AgentChoice, now: Date): boolean {
  const until = usableAt(limited, element);
  return until === null || until.getTime() <= now.getTime();
}

/**
 * The chain element a running session can become without ending: the highest-priority free element of
 * the same harness, other than the one it runs on. It never crosses a harness, because one agent process
 * cannot turn into another, and it skips an element that names no model, because there is nothing to
 * select for it. A session whose choice is not a chain member has no target, as it has no rotation.
 *
 * @example
 * switchTarget(chain, high, { [keyOf(high)]: later }, now); // => the next devin element, or null
 */
export function switchTarget(
  fb: FallbackChain,
  current: AgentChoice,
  limited: Record<string, string>,
  now: Date,
): AgentChoice | null {
  if (indexInChain(fb.chain, current) === -1) return null;
  const free = (element: AgentChoice): boolean =>
    element.agent === current.agent &&
    element.model !== null &&
    !sameChoice(element, current) &&
    isFree(limited, element, now);
  return fb.chain.find(free) ?? null;
}

/**
 * The chain element the next session runs, worked out at each iteration boundary. Priority order, not
 * recency: when the head's mark has expired it is probed again even from deep in the chain. When every
 * element is marked the soonest one is the answer, after a wait for it — a session started early would
 * only be rejected and re-marked.
 */
export function pickInChain(
  fb: FallbackChain,
  current: AgentChoice,
  limited: Record<string, string>,
  now: Date,
): RotationPick {
  const index = indexInChain(fb.chain, current);
  if (index === -1) return { kind: "keep" };
  const marked = fb.chain.map((element, at) => ({ element, at, until: usableAt(limited, element) }));
  const eligible = marked.filter((entry) => isFree(limited, entry.element, now));
  if (eligible.length === 0) {
    const soonest = marked.reduce((a, b) => ((a.until as Date) <= (b.until as Date) ? a : b));
    return { kind: "wait", choice: soonest.element, wakeAt: (soonest.until as Date).toISOString() };
  }
  const best = eligible.reduce((a, b) => (a.at <= b.at ? a : b));
  if (best.at === index) return { kind: "keep" };
  return { kind: "choose", choice: best.element };
}

/**
 * The state a `rotation.json` holds. Like the choice file it is refused with its path and the shape it
 * should have: the loop reads it between iterations and must not guess at it.
 *
 * @example
 * parseRotationFile('{"limited":{}}', "/run/rotation.json"); // => { limited: {} }
 */
export function parseRotationFile(text: string, path: string): RotationState {
  const refusal = (why: string): Error =>
    new Error(`rotation file ${path} ${why}: expected ${FILE_SHAPE}, got ${text}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw refusal("is not valid JSON");
  }
  const limited = (parsed as Record<string, unknown> | null)?.["limited"];
  if (typeof limited !== "object" || limited === null || Array.isArray(limited)) {
    throw refusal("has no limited mapping");
  }
  for (const [key, value] of Object.entries(limited)) {
    if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
      throw refusal(`has an until that is not an ISO time at ${JSON.stringify(key)}`);
    }
  }
  const strikes = parseStrikes((parsed as Record<string, unknown>)["strikes"], refusal);
  return strikes === undefined
    ? { limited: limited as Record<string, string> }
    : { limited: limited as Record<string, string>, strikes };
}

function parseStrikes(raw: unknown, refusal: (why: string) => Error): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw refusal("has an invalid strikes mapping");
  }
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw refusal(`has an invalid strike count at ${JSON.stringify(key)}`);
    }
  }
  return raw as Record<string, number>;
}
