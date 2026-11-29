import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_CRASHES_IN_A_ROW,
  MAX_STALLED_ITERATIONS,
  ProgressTracker,
} from "./progress.ts";
import { assertPartial } from "./testing/assertions.ts";

const DONE = { kind: "done", head: "abc" } as const;
const STALLED = { kind: "stalled", reason: "no commit" } as const;
const CRASHED = { kind: "crashed" } as const;

describe("ProgressTracker", () => {
  it("keeps going after a finished iteration", () => {
    assert.deepEqual(new ProgressTracker().record(DONE), { keepGoing: true });
  });

  it("ends the run on a halt, carrying its reason", () => {
    assert.deepEqual(
      new ProgressTracker().record({ kind: "halted", reason: "weekly_limit" }),
      {
        keepGoing: false,
        reason: "halted: weekly_limit",
      },
    );
  });

  it("ends the run after repeated stalls but forgives one", () => {
    const tracker = new ProgressTracker();
    const verdicts = Array.from({ length: MAX_STALLED_ITERATIONS }, () =>
      tracker.record(STALLED),
    );

    assert.deepEqual(verdicts[0], { keepGoing: true });
    assertPartial(verdicts.at(-1), { keepGoing: false });
  });

  it("forgives a stall that is followed by a finished iteration", () => {
    const tracker = new ProgressTracker();

    tracker.record(STALLED);
    tracker.record(DONE);

    assert.deepEqual(tracker.record(STALLED), { keepGoing: true });
  });

  it("ends the run when the agent keeps crashing", () => {
    const tracker = new ProgressTracker();
    const verdicts = Array.from({ length: MAX_CRASHES_IN_A_ROW }, () =>
      tracker.record(CRASHED),
    );

    assert.deepEqual(verdicts[0], { keepGoing: true });
    assertPartial(verdicts.at(-1), { keepGoing: false });
  });
});

describe("ProgressTracker and the fallback chain's yields", () => {
  const CHAIN_YIELD = { kind: "yielded", reason: "limited until later", viaChain: true } as const;
  const HANDLER_YIELD = { kind: "yielded", reason: "limited until later" } as const;

  it("never ends the run however many limit yields in a row, because the loop waits for a mark to expire between them", () => {
    const tracker = new ProgressTracker();

    for (let yields = 0; yields < 50; yields += 1) {
      assert.deepEqual(tracker.record(CHAIN_YIELD), { keepGoing: true });
    }
  });

  it("is neutral: a chain yield neither forgives a stall nor counts as one", () => {
    const tracker = new ProgressTracker();

    tracker.record(STALLED);
    tracker.record(CHAIN_YIELD);

    assertPartial(tracker.record(STALLED), { keepGoing: false });
  });

  it("still ends the run on repeated handler yields, which move to another agent without waiting", () => {
    const tracker = new ProgressTracker();

    tracker.record(HANDLER_YIELD);

    assertPartial(tracker.record(HANDLER_YIELD), { keepGoing: false });
  });

  it("still ends the run on a stuck row, however many limit yields came between", () => {
    const tracker = new ProgressTracker();

    for (let round = 0; round < MAX_STALLED_ITERATIONS - 1; round += 1) {
      tracker.record(STALLED);
      tracker.record(CHAIN_YIELD);
    }

    assertPartial(tracker.record(STALLED), { keepGoing: false });
  });
});
