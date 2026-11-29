import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runIteration } from "./iteration.ts";
import { ChannelClosedError, RpcError } from "./json-rpc.ts";
import type { AgentChoice } from "./agent-choice.ts";
import { build, commitsInBypass, type Parts } from "./testing/iteration-harness.ts";

const MINUTE = 60_000;
const HIGH: AgentChoice = { agent: "devin", model: "swe-2-high", effort: null };
const FLASH: AgentChoice = { agent: "devin", model: "swe-2-flash-high", effort: null };
const WAKE_AT = "2026-11-29T13:20:00.000Z";

/** A turn that ends with the adapter's rejected rate-limit reading. */
const rejectedAt = (resetsAtMs: number) => (parts: Parts) => [
  () => {
    parts.ledger.apply({ type: "rate_limit", status: "rejected", resetsAtMs, limitType: "five_hour" });
    return "end_turn" as const;
  },
  commitsInBypass(parts),
];

describe("runIteration fallback rotation", () => {
  it("yields on a qualifying limit instead of sleeping, and journals the mark", async () => {
    const { deps, agent, clock, events } = build(rejectedAt(80 * MINUTE));
    let consulted = 0;
    deps.rotateOnLimit = async () => {
      consulted += 1;
      return { kind: "yield", wakeAt: "2026-11-27T13:21:00.000Z", reason: "limited until then; the next session runs on devin, model swe-2-flash-high" };
    };

    const outcome = await runIteration(deps);

    assert.equal(consulted, 1);
    assert.equal(outcome.kind, "yielded");
    assert.ok(outcome.kind === "yielded" && outcome.reason.includes("swe-2-flash-high"));
    assert.ok(outcome.kind === "yielded" && outcome.viaChain === true);
    assert.ok(events.some((e) => e.type === "rate_limited" && e["wakeAt"] === "2026-11-27T13:21:00.000Z"));
    assert.deepEqual(clock.sleeps, []);
    assert.equal(agent.promptTexts().length, 1);
  });

  it("leaves the wait to the limit path when the consult declines", async () => {
    const { deps, clock } = build(rejectedAt(5 * MINUTE));

    await runIteration(deps);

    assert.ok(clock.sleeps.includes(5 * MINUTE + 60_000));
  });

  it("consults the chain even on a limit that would halt, so a monthly cap can rotate", async () => {
    const { deps, events } = build((parts) => [
      () => {
        throw new RpcError(-32000, "monthly usage limit");
      },
      commitsInBypass(parts),
    ]);
    deps.classifyError = () => ({ kind: "monthly" });
    deps.rotateOnLimit = async () => ({
      kind: "yield",
      wakeAt: "2026-11-28T12:00:00.000Z",
      reason: "limited; the next session runs on claude",
    });

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "yielded");
    assert.ok(events.some((e) => e.type === "rate_limited"));
  });

  it("halts a monthly cap as before when the consult declines", async () => {
    const { deps } = build(() => [
      () => {
        throw new RpcError(-32000, "monthly usage limit");
      },
    ]);
    deps.classifyError = () => ({ kind: "monthly" });

    const outcome = await runIteration(deps);

    assert.deepEqual(outcome, { kind: "halted", reason: "monthly_limit" });
  });

  it("never consults the chain on a turn that hit no limit", async () => {
    const { deps } = build((parts) => [commitsInBypass(parts)]);
    let consulted = 0;
    deps.rotateOnLimit = async () => {
      consulted += 1;
      return null;
    };

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.equal(consulted, 0);
  });
});

describe("runIteration in-session switch", () => {
  it("carries on with continue, without sleeping or ending, when the chain switched the session in place", async () => {
    const { deps, agent, clock, events } = build(rejectedAt(80 * MINUTE));
    deps.rotateOnLimit = async () => ({ kind: "switched", wakeAt: WAKE_AT, from: HIGH, to: FLASH });

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.deepEqual(agent.promptTexts().slice(1), ["continue"]);
    assert.deepEqual(clock.sleeps, []);
    const journal = events.map((e) => e.type).filter((type) => type === "rate_limited" || type === "model_switched");
    assert.deepEqual(journal, ["rate_limited", "model_switched"]);
    assert.ok(events.some((e) => e.type === "model_switched" && e["why"] === "limit" && e["from"] === HIGH && e["to"] === FLASH));
  });

  it("switches on a limit the agent reported as a failed prompt, as Devin does", async () => {
    const { deps, agent, clock } = build((parts) => [
      () => {
        throw new RpcError(-32010, "Reached free model rate limit. Your limit will reset in 26 minutes (at 05:01 UTC).");
      },
      commitsInBypass(parts),
    ]);
    deps.classifyError = () => ({ kind: "until", wakeAt: new Date(Date.parse(WAKE_AT)) });
    deps.rotateOnLimit = async () => ({ kind: "switched", wakeAt: WAKE_AT, from: HIGH, to: FLASH });

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "done");
    assert.deepEqual(agent.promptTexts().slice(1), ["continue"]);
    assert.deepEqual(clock.sleeps, []);
  });

  it("yields when the switched session hits the next limit and the chain has nothing left to switch to", async () => {
    const { deps, agent } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "rate_limit", status: "rejected", resetsAtMs: 80 * MINUTE, limitType: "five_hour" });
        return "end_turn" as const;
      },
      () => {
        parts.ledger.apply({ type: "rate_limit", status: "rejected", resetsAtMs: 80 * MINUTE, limitType: "five_hour" });
        return "end_turn" as const;
      },
    ]);
    const answers = [
      { kind: "switched", wakeAt: WAKE_AT, from: HIGH, to: FLASH },
      { kind: "yield", wakeAt: WAKE_AT, reason: "limited; the next session waits" },
    ] as const;
    deps.rotateOnLimit = async () => answers[Math.min(agent.promptTexts().length - 1, 1)] ?? null;

    const outcome = await runIteration(deps);

    assert.equal(outcome.kind, "yielded");
    assert.equal(agent.promptTexts().length, 2);
  });
});

describe("runIteration probing back up the chain", () => {
  it("asks before every turn, and journals a switch back before that turn starts", async () => {
    const { deps, events } = build((parts) => [commitsInBypass(parts)]);
    let asked = 0;
    deps.probePreferred = async () => {
      asked += 1;
      return { from: FLASH, to: HIGH };
    };

    await runIteration(deps);

    assert.equal(asked, 1);
    const types = events.map((e) => e.type);
    assert.ok(types.indexOf("model_switched") < types.indexOf("turn_started"));
    assert.ok(events.some((e) => e.type === "model_switched" && e["why"] === "limit_lifted" && e["to"] === HIGH));
  });

  it("journals nothing when there is nothing to probe back to", async () => {
    const { deps, events } = build((parts) => [commitsInBypass(parts)]);

    await runIteration(deps);

    assert.equal(events.some((e) => e.type === "model_switched"), false);
  });
});

describe("runIteration when the agent's channel is dead during a switch", () => {
  it("ends as crashed, not as an exception, when the switch meets a closed channel", async () => {
    const { deps } = build(rejectedAt(80 * MINUTE));
    deps.rotateOnLimit = async () => {
      throw new ChannelClosedError("session/set_config_option");
    };

    assert.deepEqual(await runIteration(deps), { kind: "crashed" });
  });

  it("ends as crashed when the probe back up meets a closed channel", async () => {
    const { deps, agent } = build((parts) => [commitsInBypass(parts)]);
    deps.probePreferred = async () => {
      throw new ChannelClosedError("session/set_config_option");
    };

    assert.deepEqual(await runIteration(deps), { kind: "crashed" });
    assert.equal(agent.promptTexts().length, 0);
  });

  it("does not consult the chain about a limit on a turn that crashed: the session is gone", async () => {
    const { deps } = build((parts) => [
      () => {
        parts.ledger.apply({ type: "rate_limit", status: "rejected", resetsAtMs: 80 * MINUTE, limitType: "five_hour" });
        throw new ChannelClosedError("session/prompt");
      },
    ]);
    let consulted = 0;
    deps.rotateOnLimit = async () => {
      consulted += 1;
      return { kind: "switched", wakeAt: WAKE_AT, from: HIGH, to: FLASH };
    };

    assert.deepEqual(await runIteration(deps), { kind: "crashed" });
    assert.equal(consulted, 0);
  });
});

describe("runIteration yield from a workflow handler", () => {
  it("is not marked as the chain's, so the no-progress breaker still counts it", async () => {
    const { deps } = build(rejectedAt(80 * MINUTE));
    deps.yieldOnLimit = () => "limited until later";

    const outcome = await runIteration(deps);

    assert.deepEqual(outcome, { kind: "yielded", reason: "limited until later" });
  });
});
