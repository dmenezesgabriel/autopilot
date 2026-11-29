import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runLoop, shipRow, type LoopResult } from "./testing/loop-harness.ts";

/** A claude chain of two models, with no effort so the scripted agent needs no thought-level option. */
const CHAIN = `harness: claude
harnesses:
  claude: { model: sonnet }
limits:
  fallback:
    min_wait_minutes: 10
    retry_after_minutes: 30
    chain:
      - { harness: claude, model: sonnet }
      - { harness: claude, model: haiku }
`;
const ROWS = { "docs/backlog.md": "| ID | State |\n| `R-1` | open ← next |\n" };
const typesOf = (result: LoopResult): string[] => result.events.map((event) => String(event["type"]));

describe("a usage limit with a fallback chain of one harness", () => {
  it("moves the running session to the next model and finishes the row in the same session", async () => {
    const result = await runLoop({
      workflow: CHAIN,
      sessions: [{ plan: "Ship R-1.", models: { current: "sonnet", offered: ["sonnet", "haiku"] }, rateLimit: { resetsInSeconds: 4800 }, work: shipRow("R-1", null, "ship R-1") }],
      files: ROWS,
      timeoutMs: 30_000,
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.commits, ["ship R-1"]);
    assert.equal(typesOf(result).filter((type) => type === "session_started").length, 1);
    assert.equal(typesOf(result).includes("iteration_yielded"), false);
    assert.deepEqual((await result.state("models.log")).trim().split("\n"), ["session 1: sonnet", "session 1: haiku"]);
    const switched = result.events.find((event) => event["type"] === "model_switched");
    assert.deepEqual(switched?.["to"], { agent: "claude", model: "haiku", effort: null });
    assert.equal(switched?.["why"], "limit");
    const marks = JSON.parse(await result.read(".run/rotation.json")) as { limited: Record<string, string> };
    assert.deepEqual(Object.keys(marks.limited), ['["claude","sonnet",null]']);
  });

  it("journals the refusal and yields, leaving the session's work in the tree, when the agent does not offer the model", async () => {
    const result = await runLoop({
      workflow: CHAIN,
      sessions: [{ plan: "Ship R-1.", models: { current: "sonnet", offered: ["sonnet"] }, rateLimit: { resetsInSeconds: 4800 } }],
      files: ROWS,
      timeoutMs: 30_000,
      during: async (live) => {
        await live.waitForEvent("iteration_yielded");
        await live.kill("SIGTERM");
      },
    });

    const failed = result.events.find((event) => event["type"] === "model_switch_failed");
    assert.deepEqual(failed?.["to"], { agent: "claude", model: "haiku", effort: null });
    assert.match(String(failed?.["error"]), /"haiku" is not a model the agent offers/);
    assert.equal(typesOf(result).includes("model_switched"), false);
    assert.equal(typesOf(result).includes("iteration_yielded"), true);
    assert.equal(typesOf(result).filter((type) => type === "session_started").length, 1);
  });
});

describe("a loop whose every model is limited, run overnight", () => {
  it("waits for the first mark to expire through any number of limited sessions and then ships the row, never ending on no progress", async () => {
    const limited = { plan: "Ship R-1.", models: { current: "sonnet", offered: ["sonnet"] }, rateLimit: { resetsInSeconds: 3 } };
    const result = await runLoop({
      workflow: CHAIN.replace("min_wait_minutes: 10", "min_wait_minutes: 0"),
      sessions: [limited, limited, limited, { plan: "Ship R-1.", models: limited.models, work: shipRow("R-1", null, "ship R-1") }],
      files: ROWS,
      timeoutMs: 90_000,
    });

    const yields = result.events.filter((event) => event["type"] === "iteration_yielded");
    assert.equal(yields.length, 3);
    assert.ok(yields.every((event) => event["viaChain"] === true));
    assert.equal(typesOf(result).includes("loop_halted"), false);
    assert.equal(typesOf(result).filter((type) => type === "session_started").length, 4);
    assert.deepEqual(result.commits, ["ship R-1"]);
    assert.equal(result.exitCode, 0);
  });
});
