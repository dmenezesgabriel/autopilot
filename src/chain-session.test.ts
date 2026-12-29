import type { LoopEvent } from "./event-registry.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentChoice } from "./agent-choice.ts";
import { ChainSession, type ChoiceApplier, type RotationStore } from "./chain-session.ts";

import type { RateLimitVerdict } from "./rate-limit.ts";
import { keyOf, markLimited, type FallbackChain, type RotationState } from "./rotation.ts";

const HIGH: AgentChoice = { agent: "devin", model: "swe-2-high", effort: null };
const FLASH: AgentChoice = { agent: "devin", model: "swe-2-flash-high", effort: null };
const PRICED: AgentChoice = { agent: "devin", model: "deepseek-v4-1-flash-1017-high", effort: null };
const SONNET: AgentChoice = { agent: "claude", model: "sonnet", effort: "high" };

const NOW = new Date("2026-11-29T12:00:00.000Z");
const MINUTE = 60_000;

/** Records every choice the session was asked to run on, and refuses on demand like an agent that does not offer a model. */
class FakeApplier implements ChoiceApplier {
  readonly applied: AgentChoice[] = [];
  refusal: string | null = null;

  async apply(choice: AgentChoice): Promise<string | null> {
    if (this.refusal !== null) return this.refusal;
    this.applied.push(choice);
    return null;
  }
}

/** The marks held in memory, counting how often they were read and written. */
class MemoryStore implements RotationStore {
  reads = 0;
  writes = 0;

  constructor(public state: RotationState = { limited: {} }) {}

  async read(): Promise<RotationState> {
    this.reads += 1;
    return structuredClone(this.state);
  }

  async write(state: RotationState): Promise<void> {
    this.writes += 1;
    this.state = structuredClone(state);
  }
}

const chain = (...elements: AgentChoice[]): FallbackChain => ({ minWaitMs: 10 * MINUTE, retryAfterMs: 30 * MINUTE, chain: elements });
const until = (minutes: number): RateLimitVerdict => ({ kind: "until", wakeAt: new Date(NOW.getTime() + minutes * MINUTE) });

function sessionOn(current: AgentChoice, fb: FallbackChain, store = new MemoryStore()) {
  const applier = new FakeApplier();
  const events: LoopEvent[] = [];
  const session = new ChainSession(fb, current, applier, store, async (event) => void events.push(event));
  return { session, applier, store, events };
}

const markedUntil = (store: MemoryStore, choice: AgentChoice): string | undefined => store.state.limited[keyOf(choice)];

describe("ChainSession.onLimit", () => {
  it("switches in place to the next free element of the same harness, and marks the one that was limited", async () => {
    const { session, applier, store } = sessionOn(HIGH, chain(HIGH, FLASH, PRICED));

    const response = await session.onLimit(until(80), NOW);

    assert.deepEqual(response, { kind: "switched", wakeAt: new Date(NOW.getTime() + 80 * MINUTE).toISOString(), from: HIGH, to: FLASH });
    assert.deepEqual(applier.applied, [FLASH]);
    assert.equal(markedUntil(store, HIGH), new Date(NOW.getTime() + 80 * MINUTE).toISOString());
    assert.deepEqual(session.choice, FLASH);
  });

  it("walks down the chain on each limit and yields once every element of the harness is marked", async () => {
    const { session, applier } = sessionOn(HIGH, chain(HIGH, FLASH, PRICED));

    const first = await session.onLimit(until(80), NOW);
    const second = await session.onLimit(until(80), NOW);
    const third = await session.onLimit(until(80), NOW);

    assert.deepEqual([first?.kind, second?.kind, third?.kind], ["switched", "switched", "yield"]);
    assert.deepEqual(applier.applied, [FLASH, PRICED]);
    assert.deepEqual(session.choice, PRICED);
  });

  it("sleeps a short wait off instead: no mark, no switch", async () => {
    const { session, applier, store } = sessionOn(HIGH, chain(HIGH, FLASH));

    const response = await session.onLimit(until(10), NOW);

    assert.equal(response, null);
    assert.deepEqual(applier.applied, []);
    assert.equal(store.writes, 0);
  });

  it("leaves a choice outside the chain to the old limit path", async () => {
    const outside: AgentChoice = { agent: "devin", model: "swe-2-medium", effort: null };
    const { session, applier, store } = sessionOn(outside, chain(HIGH, FLASH));

    assert.equal(await session.onLimit(until(80), NOW), null);
    assert.deepEqual(applier.applied, []);
    assert.equal(store.writes, 0);
  });

  it("yields to the next session when only another harness is free, naming where it runs", async () => {
    const { session, applier } = sessionOn(HIGH, chain(HIGH, SONNET));

    const response = await session.onLimit(until(80), NOW);

    assert.equal(response?.kind, "yield");
    assert.ok(response?.kind === "yield" && response.reason.includes("claude, model sonnet"));
    assert.deepEqual(applier.applied, []);
    assert.deepEqual(session.choice, HIGH);
  });

  it("yields saying it waits when every element of every harness is marked", async () => {
    const store = new MemoryStore();
    markLimited(store.state, SONNET, new Date(NOW.getTime() + 30 * MINUTE));
    const { session } = sessionOn(HIGH, chain(HIGH, SONNET), store);

    const response = await session.onLimit(until(80), NOW);

    assert.ok(response?.kind === "yield" && response.reason.includes("waits for"));
  });

  it("keeps the mark and yields, with an event naming why, when the agent refuses the model", async () => {
    const { session, applier, store, events } = sessionOn(HIGH, chain(HIGH, FLASH));
    applier.refusal = '--model "swe-2-flash-high" is not a model the agent offers';

    const response = await session.onLimit(until(80), NOW);

    assert.equal(response?.kind, "yield");
    assert.deepEqual(session.choice, HIGH);
    assert.ok(markedUntil(store, HIGH) !== undefined);
    assert.deepEqual(events, [{ type: "model_switch_failed", to: FLASH, error: '--model "swe-2-flash-high" is not a model the agent offers' }]);
  });

  it("tries a refused model again only after retry_after, not on the next limit", async () => {
    const { session, applier, store } = sessionOn(HIGH, chain(HIGH, FLASH, PRICED));
    applier.refusal = "refused";

    await session.onLimit(until(80), NOW);

    assert.equal(markedUntil(store, FLASH), new Date(NOW.getTime() + 30 * MINUTE).toISOString());
  });

  it("doubles retry_after on repeated reset-less limits for the same model and clears strikes after a clean turn", async () => {
    const store = new MemoryStore();
    const fb = chain(HIGH, PRICED, SONNET);

    const first = sessionOn(PRICED, fb, store);
    await first.session.onLimit({ kind: "poll" }, NOW);
    assert.equal(markedUntil(store, PRICED), new Date(NOW.getTime() + 30 * MINUTE).toISOString());

    const second = sessionOn(PRICED, fb, store);
    await second.session.onLimit({ kind: "poll" }, new Date(NOW.getTime() + 31 * MINUTE));
    assert.equal(markedUntil(store, PRICED), new Date(NOW.getTime() + 91 * MINUTE).toISOString());

    const third = sessionOn(PRICED, fb, store);
    await third.session.recordSuccess();
    await third.session.onLimit({ kind: "poll" }, new Date(NOW.getTime() + 200 * MINUTE));
    assert.equal(markedUntil(store, PRICED), new Date(NOW.getTime() + 230 * MINUTE).toISOString());
  });
});

describe("ChainSession.onStartRefused", () => {
  const REFUSAL = '--model "swe-2-high" is not a model the agent offers';

  it("marks the refused element for retry_after, journals it and names what runs next", async () => {
    const { session, store, events } = sessionOn(HIGH, chain(HIGH, SONNET));

    const reason = await session.onStartRefused(REFUSAL, NOW);

    assert.ok(reason?.startsWith(REFUSAL) && reason.includes("claude, model sonnet"));
    assert.equal(markedUntil(store, HIGH), new Date(NOW.getTime() + 30 * MINUTE).toISOString());
    assert.deepEqual(events, [{ type: "model_switch_failed", to: HIGH, error: REFUSAL }]);
  });

  it("answers null and marks nothing for a choice outside the chain", async () => {
    const { session, store, events } = sessionOn(PRICED, chain(HIGH, SONNET));

    assert.equal(await session.onStartRefused(REFUSAL, NOW), null);
    assert.equal(store.writes, 0);
    assert.deepEqual(events, []);
  });
});

describe("ChainSession.probePreferred", () => {
  it("switches back to the preferred element once its mark expired", async () => {
    const store = new MemoryStore();
    markLimited(store.state, HIGH, new Date(NOW.getTime() - MINUTE));
    const { session, applier } = sessionOn(FLASH, chain(HIGH, FLASH), store);

    const back = await session.probePreferred(NOW);

    assert.deepEqual(back, { from: FLASH, to: HIGH });
    assert.deepEqual(applier.applied, [HIGH]);
    assert.deepEqual(session.choice, HIGH);
  });

  it("stays while the preferred element is still marked, without asking the agent for anything", async () => {
    const store = new MemoryStore();
    markLimited(store.state, HIGH, new Date(NOW.getTime() + 20 * MINUTE));
    const { session, applier } = sessionOn(FLASH, chain(HIGH, FLASH), store);

    assert.equal(await session.probePreferred(NOW), null);
    assert.deepEqual(applier.applied, []);
  });

  it("does not move to a lower-priority element: probing only goes back up", async () => {
    const store = new MemoryStore();
    markLimited(store.state, HIGH, new Date(NOW.getTime() + 20 * MINUTE));
    const { session, applier } = sessionOn(FLASH, chain(HIGH, FLASH, PRICED), store);

    assert.equal(await session.probePreferred(NOW), null);
    assert.deepEqual(applier.applied, []);
    assert.deepEqual(session.choice, FLASH);
  });

  it("reads nothing when the session already runs on the head of the chain", async () => {
    const { session, store } = sessionOn(HIGH, chain(HIGH, FLASH));

    assert.equal(await session.probePreferred(NOW), null);
    assert.equal(store.reads, 0);
  });

  it("reads nothing for a choice outside the chain", async () => {
    const outside: AgentChoice = { agent: "devin", model: "swe-2-medium", effort: null };
    const { session, store } = sessionOn(outside, chain(HIGH, FLASH));

    assert.equal(await session.probePreferred(NOW), null);
    assert.equal(store.reads, 0);
  });

  it("stays put, marks the refused element retry_after out and journals it, when the agent refuses the probe", async () => {
    const store = new MemoryStore();
    markLimited(store.state, HIGH, new Date(NOW.getTime() - MINUTE));
    const { session, applier, events } = sessionOn(FLASH, chain(HIGH, FLASH), store);
    applier.refusal = "refused";

    assert.equal(await session.probePreferred(NOW), null);
    assert.deepEqual(session.choice, FLASH);
    assert.equal(markedUntil(store, HIGH), new Date(NOW.getTime() + 30 * MINUTE).toISOString());
    assert.deepEqual(events, [{ type: "model_switch_failed", to: HIGH, error: "refused" }]);
  });
});
