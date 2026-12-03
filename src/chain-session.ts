import type { LoopEvent } from "./event-registry.ts";
import { describeChoice, type AgentChoice } from "./agent-choice.ts";
import type { LimitResponse, ModelSwitch } from "./iteration.ts";

import type { RateLimitVerdict } from "./rate-limit.ts";
import {
  indexInChain,
  markLimited,
  pickInChain,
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
    const rotated = rotateAfterLimit(this.fb, this.current, limit, now);
    if (rotated === null) return null;
    const state = await this.store.read();
    markLimited(state, this.current, rotated.until);
    await this.store.write(state);
    const wakeAt = rotated.until.toISOString();
    const from = this.current;
    const to = switchTarget(this.fb, from, state.limited, now);
    if (to !== null && (await this.switchTo(to, state, now))) {
      return { kind: "switched", wakeAt, from, to };
    }
    return { kind: "yield", wakeAt, reason: this.yieldReason(wakeAt, state, now) };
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
    await this.emit({ type: "model_switch_failed", to, error: refusal });
    markLimited(state, to, new Date(now.getTime() + this.fb.retryAfterMs));
    await this.store.write(state);
    return false;
  }

  /** The text the journal carries: a forecast of what the next iteration boundary will pick, never a decision. */
  private yieldReason(wakeAt: string, state: RotationState, now: Date): string {
    const next = pickInChain(this.fb, this.current, state.limited, now);
    if (next.kind === "wait") {
      return `limited until ${wakeAt}; the next session waits for ${next.wakeAt} then runs on ${describeChoice(next.choice)}`;
    }
    const tail = next.kind === "choose" ? `; the next session runs on ${describeChoice(next.choice)}` : "";
    return `limited until ${wakeAt}${tail}`;
  }
}
