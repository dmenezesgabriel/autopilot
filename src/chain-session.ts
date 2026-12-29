import type { LoopEvent } from "./event-registry.ts";
import { describeChoice, type AgentChoice } from "./agent-choice.ts";
import type { LimitResponse, ModelSwitch } from "./iteration.ts";

import type { RateLimitVerdict } from "./rate-limit.ts";
import {
  clearStrikes,
  indexInChain,
  isResetless,
  keyOf,
  markLimited,
  pickInChain,
  recordResetlessStrike,
  rotateAfterLimit,
  switchTarget,
  type FallbackChain,
  type RotationState,
} from "./rotation.ts";

/** Runs the live session on a choice. Returns null when it did, else why the agent refused. */
export interface ChoiceApplier {
  apply(choice: AgentChoice): Promise<string | null>;
}

/** Where the marks live between iterations; the loop reads them again at each boundary. */
export interface RotationStore {
  read(): Promise<RotationState>;
  write(state: RotationState): Promise<void>;
}

/**
 * A session's walk along the fallback chain. On a limit that is worth leaving it moves to the next free
 * element of its own harness without ending, which keeps the conversation and every background command;
 * only when no such element is free does it hand the iteration back to be yielded. At a turn boundary it
 * goes back up the chain once a better element's mark has expired. A refusal by the agent never loses
 * the session: it stays where it is and the journal says why.
 *
 * @example
 * const walk = new ChainSession(chain, { agent: "devin", model: "swe-2-high", effort: null }, applier, store, emit);
 * await walk.onLimit(limit, new Date()); // => { kind: "switched", ... } or { kind: "yield", ... } or null
 */
export class ChainSession {
  private readonly clearedKeys = new Set<string>();

  constructor(
    private readonly fb: FallbackChain,
    private current: AgentChoice,
    private readonly applier: ChoiceApplier,
    private readonly store: RotationStore,
    private readonly emit: (event: LoopEvent) => Promise<void>,
  ) {}

  get choice(): AgentChoice {
    return this.current;
  }

  /** What to do about a limit: null leaves it to the wait path, as it was before the chain existed. */
  async onLimit(limit: RateLimitVerdict, now: Date): Promise<LimitResponse | null> {
    if (indexInChain(this.fb.chain, this.current) === -1) return null;
    const resetless = isResetless(limit);
    const cached = resetless ? await this.store.read() : null;
    const strikes = cached === null ? 1 : (cached.strikes?.[keyOf(this.current)] ?? 0) + 1;
    const rotated = rotateAfterLimit(this.fb, this.current, limit, now, strikes);
    if (rotated === null) return null;
    const state = cached ?? (await this.store.read());
    markLimited(state, this.current, rotated.until);
    updateStrikes(state, this.current, resetless);
    this.clearedKeys.delete(keyOf(this.current));
    await this.store.write(state);
    const wakeAt = rotated.until.toISOString();
    const from = this.current;
    const to = switchTarget(this.fb, from, state.limited, now);
    if (to !== null && (await this.switchTo(to, state, now))) {
      return { kind: "switched", wakeAt, from, to };
    }
    return { kind: "yield", wakeAt, reason: this.yieldReason(wakeAt, state, now) };
  }

  /**
   * What to do when the agent refuses the session's own choice before any work: a chain element is marked
   * as a refused switch is and the iteration yields, so the next boundary picks another; null for a choice
   * outside the chain, which nothing may silently replace.
   *
   * @example
   * await walk.onStartRefused('--model "x" is not a model the agent offers', new Date()); // => the yield's reason, or null
   */
  async onStartRefused(refusal: string, now: Date): Promise<string | null> {
    if (indexInChain(this.fb.chain, this.current) === -1) return null;
    const state = await this.store.read();
    await this.markRefused(this.current, refusal, state, now);
    return `${refusal}; ${this.forecast(state, now)}`;
  }

  /** Clears backoff strikes once the current choice completes a turn cleanly, at most one store check per choice. */
  async recordSuccess(): Promise<void> {
    if (indexInChain(this.fb.chain, this.current) === -1) return;
    const key = keyOf(this.current);
    if (this.clearedKeys.has(key)) return;
    this.clearedKeys.add(key);
    const state = await this.store.read();
    if (clearStrikes(state, this.current)) await this.store.write(state);
  }

  /** Back up to a higher-priority element whose mark has expired, or null when there is none or it refused. */
  async probePreferred(now: Date): Promise<ModelSwitch | null> {
    const index = indexInChain(this.fb.chain, this.current);
    if (index <= 0) return null;
    const state = await this.store.read();
    const to = switchTarget(this.fb, this.current, state.limited, now);
    if (to === null || indexInChain(this.fb.chain, to) > index) return null;
    const from = this.current;
    return (await this.switchTo(to, state, now)) ? { from, to } : null;
  }

  /** Applies a choice; a refusal is journaled and the element is not tried again until retry_after. */
  private async switchTo(to: AgentChoice, state: RotationState, now: Date): Promise<boolean> {
    const refusal = await this.applier.apply(to);
    if (refusal === null) {
      this.current = to;
      return true;
    }
    await this.markRefused(to, refusal, state, now);
    return false;
  }

  private async markRefused(refused: AgentChoice, refusal: string, state: RotationState, now: Date): Promise<void> {
    await this.emit({ type: "model_switch_failed", to: refused, error: refusal });
    markLimited(state, refused, new Date(now.getTime() + this.fb.retryAfterMs));
    await this.store.write(state);
  }

  private yieldReason(wakeAt: string, state: RotationState, now: Date): string {
    return `limited until ${wakeAt}; ${this.forecast(state, now)}`;
  }

  /** The text the journal carries: a forecast of what the next iteration boundary will pick, never a decision. */
  private forecast(state: RotationState, now: Date): string {
    const next = pickInChain(this.fb, this.current, state.limited, now);
    if (next.kind === "wait") return `the next session waits for ${next.wakeAt} then runs on ${describeChoice(next.choice)}`;
    return `the next session runs on ${describeChoice(next.kind === "choose" ? next.choice : this.current)}`;
  }
}

function updateStrikes(state: RotationState, choice: AgentChoice, resetless: boolean): void {
  if (resetless) {
    recordResetlessStrike(state, choice);
    return;
  }
  clearStrikes(state, choice);
}
