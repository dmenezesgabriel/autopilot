import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentChoice } from "./agent-choice.ts";
import type { RateLimitVerdict } from "./rate-limit.ts";
import {
  indexInChain,
  limitUntil,
  markLimited,
  parseRotationFile,
  pickInChain,
  rotateAfterLimit,
  switchTarget,
  type FallbackChain,
  type RotationState,
} from "./rotation.ts";

const HIGH: AgentChoice = { agent: "devin", model: "swe-2-high", effort: null };
const FLASH: AgentChoice = { agent: "devin", model: "swe-2-flash-high", effort: null };
const SONNET: AgentChoice = { agent: "claude", model: "sonnet", effort: "high" };
const OUTSIDE: AgentChoice = { agent: "devin", model: "swe-2-flash-medium", effort: null };

const NOW = new Date("2026-11-27T12:00:00.000Z");
const MINUTE = 60_000;

function chainWith(over: Partial<FallbackChain> = {}): FallbackChain {
  return {
    minWaitMs: 10 * MINUTE,
    retryAfterMs: 30 * MINUTE,
    chain: [HIGH, FLASH, SONNET],
    ...over,
  };
}

function marked(entries: Array<[AgentChoice, number]>): Record<string, string> {
  const limited: Record<string, string> = {};
  const state: RotationState = { limited };
  for (const [choice, offsetMs] of entries) {
    markLimited(state, choice, new Date(NOW.getTime() + offsetMs));
  }
  return limited;
}

const until = (offsetMs: number): RateLimitVerdict => ({
  kind: "until",
  wakeAt: new Date(NOW.getTime() + offsetMs),
});

describe("rotateAfterLimit", () => {
  it("ignores a session whose choice is not a chain member", () => {
    assert.equal(rotateAfterLimit(chainWith(), OUTSIDE, until(60 * MINUTE), NOW), null);
  });

  it("sleeps a wait at or under min_wait off in-session", () => {
    assert.equal(rotateAfterLimit(chainWith(), HIGH, until(10 * MINUTE), NOW), null);
  });

  it("rotates a wait over min_wait, marked until the reset the agent reported", () => {
    const rotated = rotateAfterLimit(chainWith(), HIGH, until(80 * MINUTE), NOW);
    assert.equal(rotated?.until.toISOString(), new Date(NOW.getTime() + 80 * MINUTE).toISOString());
  });

  it("marks a poll verdict (no reset) retry_after out, which outruns the default min_wait", () => {
    const rotated = rotateAfterLimit(chainWith(), HIGH, { kind: "poll" }, NOW);
    assert.equal(rotated?.until.toISOString(), new Date(NOW.getTime() + 30 * MINUTE).toISOString());
  });

  it("marks a monthly cap retry_after out instead of halting", () => {
    const rotated = rotateAfterLimit(chainWith(), HIGH, { kind: "monthly" }, NOW);
    assert.equal(rotated?.until.toISOString(), new Date(NOW.getTime() + 30 * MINUTE).toISOString());
  });

  it("marks a weekly limit at its reported reset", () => {
    const wakeAt = new Date(NOW.getTime() + 4 * 24 * 60 * MINUTE);
    const rotated = rotateAfterLimit(chainWith(), SONNET, { kind: "weekly", wakeAt }, NOW);
    assert.equal(rotated?.until.toISOString(), wakeAt.toISOString());
  });

  it("a weekly limit with no reset is marked retry_after out", () => {
    const rotated = rotateAfterLimit(chainWith(), SONNET, { kind: "weekly", wakeAt: null }, NOW);
    assert.equal(rotated?.until.toISOString(), new Date(NOW.getTime() + 30 * MINUTE).toISOString());
  });

  it("backs off exponentially on consecutive reset-less limits up to 16x, while keeping explicit reset times untouched", () => {
    assert.equal(
      rotateAfterLimit(chainWith(), HIGH, { kind: "poll" }, NOW, 2)?.until.toISOString(),
      new Date(NOW.getTime() + 60 * MINUTE).toISOString(),
    );
    assert.equal(
      rotateAfterLimit(chainWith(), HIGH, { kind: "poll" }, NOW, 3)?.until.toISOString(),
      new Date(NOW.getTime() + 120 * MINUTE).toISOString(),
    );
    assert.equal(
      rotateAfterLimit(chainWith(), HIGH, { kind: "poll" }, NOW, 10)?.until.toISOString(),
      new Date(NOW.getTime() + 16 * 30 * MINUTE).toISOString(),
    );
    assert.equal(
      rotateAfterLimit(chainWith(), HIGH, until(80 * MINUTE), NOW, 5)?.until.toISOString(),
      new Date(NOW.getTime() + 80 * MINUTE).toISOString(),
    );
  });
});

describe("limitUntil", () => {
  it("keeps the reset time an until verdict carries", () => {
    assert.equal(limitUntil(until(20 * MINUTE), NOW, 30 * MINUTE).getTime(), NOW.getTime() + 20 * MINUTE);
  });

  it("invents a retry_after reset for verdicts that report none", () => {
    assert.equal(limitUntil({ kind: "poll" }, NOW, 30 * MINUTE).getTime(), NOW.getTime() + 30 * MINUTE);
  });
});

describe("pickInChain", () => {
  const fb = chainWith();

  it("keeps an unmarked current", () => {
    assert.deepEqual(pickInChain(fb, HIGH, {}, NOW), { kind: "keep" });
  });

  it("keeps a current whose mark already expired", () => {
    const limited = marked([[HIGH, -MINUTE]]);
    assert.deepEqual(pickInChain(fb, HIGH, limited, NOW), { kind: "keep" });
  });

  it("leaves a choice outside the chain alone", () => {
    assert.deepEqual(pickInChain(fb, OUTSIDE, {}, NOW), { kind: "keep" });
  });

  it("rotates past a marked current to the next unmarked element", () => {
    const limited = marked([[HIGH, 60 * MINUTE]]);
    assert.deepEqual(pickInChain(fb, HIGH, limited, NOW), { kind: "choose", choice: FLASH });
  });

  it("probes back to the head once its mark expired, in priority order not recency", () => {
    const limited = marked([[HIGH, -MINUTE]]);
    assert.deepEqual(pickInChain(fb, SONNET, limited, NOW), { kind: "choose", choice: HIGH });
  });

  it("skips marked middle elements", () => {
    const limited = marked([[HIGH, 60 * MINUTE], [FLASH, 60 * MINUTE]]);
    assert.deepEqual(pickInChain(fb, HIGH, limited, NOW), { kind: "choose", choice: SONNET });
  });

  it("waits on the soonest mark when every element is limited", () => {
    const limited = marked([[HIGH, 30 * MINUTE], [FLASH, 10 * MINUTE], [SONNET, 60 * MINUTE]]);
    assert.deepEqual(pickInChain(fb, HIGH, limited, NOW), {
      kind: "wait",
      choice: FLASH,
      wakeAt: new Date(NOW.getTime() + 10 * MINUTE).toISOString(),
    });
  });
});

describe("keyOf via indexInChain", () => {
  it("tells two models of one harness apart", () => {
    assert.equal(indexInChain([HIGH, FLASH], FLASH), 1);
    assert.equal(indexInChain([HIGH, FLASH], OUTSIDE), -1);
  });
});

describe("parseRotationFile", () => {
  it("reads an empty state", () => {
    assert.deepEqual(parseRotationFile('{"limited":{}}', "rotation.json"), { limited: {} });
  });

  it("reads marked elements", () => {
    const state = parseRotationFile('{"limited":{"k":"2026-11-27T13:00:00.000Z"}}', "rotation.json");
    assert.equal(state.limited["k"], "2026-11-27T13:00:00.000Z");
  });

  it("refuses text that is not JSON, with the path and the expected shape", () => {
    assert.throws(
      () => parseRotationFile("not json", "/run/rotation.json"),
      /rotation file \/run\/rotation\.json is not valid JSON/,
    );
  });

  it("refuses a mapping that is not a rotation", () => {
    assert.throws(
      () => parseRotationFile('{"other":{}}', "rotation.json"),
      /has no limited mapping/,
    );
  });

  it("refuses an until that is not a time", () => {
    assert.throws(
      () => parseRotationFile('{"limited":{"k":"soon"}}', "rotation.json"),
      /not an ISO time/,
    );
  });

  it("reads optional strike counts and refuses non-integer strikes", () => {
    assert.deepEqual(parseRotationFile('{"limited":{},"strikes":{"k":3}}', "rotation.json"), {
      limited: {},
      strikes: { k: 3 },
    });
    assert.throws(
      () => parseRotationFile('{"limited":{},"strikes":{"k":"two"}}', "rotation.json"),
      /strike count/,
    );
  });
});

describe("switchTarget", () => {
  const LOW: AgentChoice = { agent: "devin", model: "deepseek-v4-1-flash-1017-high", effort: null };
  const devinChain = chainWith({ chain: [HIGH, FLASH, LOW] });

  it("names the next unmarked element of the same harness, past the marked current", () => {
    const limited = marked([[HIGH, 60 * MINUTE]]);
    assert.deepEqual(switchTarget(devinChain, HIGH, limited, NOW), FLASH);
  });

  it("never leaves the harness: a session cannot become another agent in place", () => {
    const limited = marked([[HIGH, 60 * MINUTE], [FLASH, 60 * MINUTE]]);
    assert.equal(switchTarget(chainWith(), HIGH, limited, NOW), null);
  });

  it("skips marked elements and takes the next one that is free", () => {
    const limited = marked([[HIGH, 60 * MINUTE], [FLASH, 60 * MINUTE]]);
    assert.deepEqual(switchTarget(devinChain, HIGH, limited, NOW), LOW);
  });

  it("takes priority order, not recency: an expired head beats a later free element", () => {
    const limited = marked([[HIGH, -MINUTE], [FLASH, 60 * MINUTE]]);
    assert.deepEqual(switchTarget(devinChain, FLASH, limited, NOW), HIGH);
  });

  it("has no target when every element of the harness is marked", () => {
    const limited = marked([[HIGH, 60 * MINUTE], [FLASH, 60 * MINUTE], [LOW, 60 * MINUTE]]);
    assert.equal(switchTarget(devinChain, HIGH, limited, NOW), null);
  });

  it("leaves a choice outside the chain alone, so an operator override is never switched away", () => {
    assert.equal(switchTarget(devinChain, OUTSIDE, marked([]), NOW), null);
  });

  it("skips an element that names no model: a running session has nothing to select for it", () => {
    const blank: AgentChoice = { agent: "devin", model: null, effort: null };
    const chain = chainWith({ chain: [HIGH, blank, LOW] });
    assert.deepEqual(switchTarget(chain, HIGH, marked([[HIGH, 60 * MINUTE]]), NOW), LOW);
  });

  it("may name the same model at another effort", () => {
    const high: AgentChoice = { agent: "claude", model: "sonnet", effort: "high" };
    const low: AgentChoice = { agent: "claude", model: "sonnet", effort: "low" };
    const chain = chainWith({ chain: [high, low] });
    assert.deepEqual(switchTarget(chain, high, marked([[high, 60 * MINUTE]]), NOW), low);
  });
});
