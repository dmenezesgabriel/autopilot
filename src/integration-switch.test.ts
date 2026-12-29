import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

describe("a chain model the agent no longer offers when a session starts", () => {
  const gone = { plan: "Ship R-1.", models: { current: "haiku", offered: ["haiku"] } };
  const refusal = /--model "sonnet" is not a model the agent offers/;

  it("skips to the next chain element and ships the row, marking and naming the refused one", async () => {
    const result = await runLoop({
      workflow: CHAIN,
      sessions: [gone, { ...gone, work: shipRow("R-1", null, "ship R-1") }],
      files: ROWS,
      timeoutMs: 30_000,
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.commits, ["ship R-1"]);
    assert.equal(typesOf(result).includes("iteration_halted"), false);
    const failed = result.events.filter((event) => event["type"] === "model_switch_failed");
    assert.equal(failed.length, 1);
    assert.deepEqual(failed[0]?.["to"], { agent: "claude", model: "sonnet", effort: null });
    assert.match(String(failed[0]?.["error"]), refusal);
    const yielded = result.events.find((event) => event["type"] === "iteration_yielded");
    assert.equal(yielded?.["viaChain"], true);
    assert.match(String(yielded?.["reason"]), refusal);
    const marks = JSON.parse(await result.read(".run/rotation.json")) as { limited: Record<string, string> };
    assert.deepEqual(Object.keys(marks.limited), ['["claude","sonnet",null]']);
  });

  it("waits for retry_after when every element is refused, trying each one once", async () => {
    const none = { plan: "Ship R-1.", models: { current: "opus", offered: ["opus"] } };
    const result = await runLoop({
      workflow: CHAIN,
      sessions: [none, none, none],
      files: ROWS,
      timeoutMs: 30_000,
      during: async (live) => {
        await live.waitForEvent("rate_limited");
        await live.kill("SIGTERM");
      },
    });

    assert.equal(typesOf(result).filter((type) => type === "model_switch_failed").length, 2);
    assert.equal(typesOf(result).filter((type) => type === "iteration_started").length, 2);
    assert.equal(typesOf(result).includes("loop_halted"), false);
  });

  it("still halts on an operator's choice outside the chain, which nothing may silently replace", async () => {
    const result = await runLoop({
      workflow: CHAIN,
      args: ["--model", "opus"],
      sessions: [gone],
      files: ROWS,
      timeoutMs: 30_000,
    });

    assert.equal(result.exitCode, 1);
    assert.equal(typesOf(result).at(-1), "loop_halted");
    assert.equal(typesOf(result).includes("model_switch_failed"), false);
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

/** Whether the loop sleeps for a limited chain between a yield and the next start, read from its journal. */
async function sleepingOnChain(journal: string): Promise<boolean> {
  const types = (await readFile(journal, "utf8").catch(() => "")).split("\n").filter((line) => line !== "").map((line) => String((JSON.parse(line) as Record<string, unknown>)["type"]));
  const yielded = types.lastIndexOf("iteration_yielded");
  if (yielded === -1) return false;
  const after = types.slice(yielded + 1);
  const limited = after.indexOf("rate_limited");
  return limited !== -1 && !after.slice(limited).includes("agent_choice_changed");
}

/**
 * The queue slots held while the loop sleeps for its chain. Each sleep lasts about 150 ms on the fast clock,
 * so a busy host can miss one or outlast it mid-read: only a read with the sleep on both sides of it counts,
 * a case gives the loop several sleeps, and missing them all fails instead of polling forever.
 */
async function slotsHeldWhileSleeping(journal: string, queueDir: string, timeoutMs: number): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await sleepingOnChain(journal)) {
      const slots = (await readdir(queueDir)).filter((name) => name.startsWith("slot-"));
      if (await sleepingOnChain(journal)) return slots;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the loop was never seen sleeping for its chain within ${timeoutMs} ms`);
}

describe("a queued loop whose every model is limited", () => {
  it("holds no host queue slot while it sleeps for the chain's first mark to expire", async () => {
    const queueDir = await mkdtemp(join(tmpdir(), "switch-queue-"));
    try {
      const limited = { plan: "Ship R-1.", models: { current: "sonnet", offered: ["sonnet"] }, rateLimit: { resetsInSeconds: 15 } };
      let slotsWhileSleeping: string[] | null = null;
      const result = await runLoop({
        workflow: CHAIN.replace("min_wait_minutes: 10", "min_wait_minutes: 0"),
        preflight: `queue: { slots: 1, priority: 1, dir: ${queueDir} }`,
        sessions: [limited, limited, limited, { plan: "Ship R-1.", models: limited.models, work: shipRow("R-1", null, "ship R-1") }],
        files: ROWS,
        timeoutMs: 90_000,
        during: async (live) => {
          slotsWhileSleeping = await slotsHeldWhileSleeping(join(live.dir, ".run", "events.jsonl"), queueDir, 80_000);
        },
      });

      assert.deepEqual(slotsWhileSleeping, []);
      assert.deepEqual(result.commits, ["ship R-1"]);
      assert.equal(result.exitCode, 0);
    } finally {
      await rm(queueDir, { recursive: true, force: true });
    }
  });
});

describe("a choice made while the loop is paused", () => {
  // No chain: a chain's own priority order would pick its head again whatever `use` chose.
  it("runs the next session on it once the loop resumes", async () => {
    const result = await runLoop({
      workflow: "harness: claude\nharnesses:\n  claude: { model: sonnet }\n",
      sessions: [{ plan: "Ship R-1.", models: { current: "sonnet", offered: ["sonnet", "haiku"] }, work: shipRow("R-1", null, "ship R-1") }],
      files: ROWS,
      timeoutMs: 60_000,
      beforeStart: async (dir) => {
        await mkdir(join(dir, ".run"), { recursive: true });
        await writeFile(join(dir, ".run", "PAUSE"), JSON.stringify({ reason: "choose a model", at: "2026-12-14T00:00:00Z" }));
      },
      during: async (live) => {
        await live.waitForEvent("preflight_wait");
        await live.cli("use", "claude", "--model", "haiku");
        await live.cli("resume");
      },
    });

    assert.equal(result.exitCode, 0);
    assert.deepEqual((await result.state("models.log")).trim().split("\n"), ["session 1: haiku"]);
  });
});

