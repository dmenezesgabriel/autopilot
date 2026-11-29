import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ModelSelectionError } from "./acp-agent.ts";
import type { AgentChoice } from "./agent-choice.ts";
import { acpApplier, type ModelSelector } from "./choice-applier.ts";
import { ChannelClosedError, RpcError } from "./json-rpc.ts";

const BEFORE: AgentChoice = { agent: "claude", model: "sonnet", effort: "high" };
const TARGET: AgentChoice = { agent: "claude", model: "haiku", effort: "low" };

/** A live agent that runs one model at one effort and can be told to refuse a model, an effort, or both. */
class FakeSelector implements ModelSelector {
  readonly calls: string[] = [];
  refuseModel: string | null = null;
  refuseEffort: string | null = null;
  failureFor: Record<string, Error> = {};
  /** Ids the agent runs but will not take a `selectModel` for, like an agent's default shown under a name it does not offer. */
  unselectable = new Set<string>();
  private model: string | null = BEFORE.model;
  private effort: string | null = BEFORE.effort;

  startOn(model: string): void {
    this.model = model;
  }

  currentModel(): string | null {
    return this.model;
  }

  currentEffort(): string | null {
    return this.effort;
  }

  async selectModel(model: string): Promise<string> {
    this.calls.push(`model ${model}`);
    const failure = this.failureFor[`model ${model}`];
    if (failure) throw failure;
    if (model === this.refuseModel || this.unselectable.has(model)) throw new ModelSelectionError(`--model "${model}" is not a model the agent offers`);
    this.model = model;
    return model;
  }

  async selectEffort(effort: string): Promise<string> {
    this.calls.push(`effort ${effort}`);
    if (effort === this.refuseEffort) throw new ModelSelectionError(`--effort "${effort}" is not an effort the agent offers`);
    this.effort = effort;
    return effort;
  }
}

describe("acpApplier", () => {
  it("selects the model, then the effort, and says it did", async () => {
    const agent = new FakeSelector();

    assert.equal(await acpApplier(agent).apply(TARGET), null);
    assert.deepEqual(agent.calls, ["model haiku", "effort low"]);
  });

  it("asks only for what the choice names: no model leaves the model, no effort leaves the effort", async () => {
    const agent = new FakeSelector();

    await acpApplier(agent).apply({ agent: "claude", model: null, effort: "low" });
    await acpApplier(agent).apply({ agent: "claude", model: "haiku", effort: null });

    assert.deepEqual(agent.calls, ["effort low", "model haiku"]);
  });

  it("reports a refused model and touches nothing else: nothing changed, so there is nothing to put back", async () => {
    const agent = new FakeSelector();
    agent.refuseModel = "haiku";

    const refusal = await acpApplier(agent).apply(TARGET);

    assert.match(refusal ?? "", /"haiku" is not a model the agent offers/);
    assert.deepEqual(agent.calls, ["model haiku"]);
    assert.equal(agent.currentModel(), "sonnet");
  });

  it("does not turn a benign refusal fatal when the id the agent runs is one it would not take back", async () => {
    const agent = new FakeSelector();
    agent.startOn("default");
    agent.unselectable.add("default");
    agent.refuseModel = "haiku";

    const refusal = await acpApplier(agent).apply(TARGET);

    assert.match(refusal ?? "", /"haiku" is not a model the agent offers/);
    assert.deepEqual(agent.calls, ["model haiku"]);
  });

  it("puts the model back when the model took and the effort was refused", async () => {
    const agent = new FakeSelector();
    agent.refuseEffort = "low";

    const refusal = await acpApplier(agent).apply(TARGET);

    assert.match(refusal ?? "", /"low" is not an effort the agent offers/);
    assert.deepEqual(agent.calls, ["model haiku", "effort low", "model sonnet", "effort high"]);
    assert.equal(agent.currentModel(), "sonnet");
    assert.equal(agent.currentEffort(), "high");
  });

  it("reports an agent's own error reply as a refusal too", async () => {
    const agent = new FakeSelector();
    agent.failureFor["model haiku"] = new RpcError(-32603, "Internal error");

    assert.match((await acpApplier(agent).apply(TARGET)) ?? "", /Internal error/);
  });

  it("does not hide a dead channel: the loop's crash path must see it", async () => {
    const agent = new FakeSelector();
    agent.failureFor["model haiku"] = new ChannelClosedError("closed");

    await assert.rejects(acpApplier(agent).apply(TARGET), ChannelClosedError);
  });

  it("fails loudly, as a model-selection error the session maps to a halt, when the previous choice cannot be put back", async () => {
    const agent = new FakeSelector();
    agent.refuseEffort = "low";
    agent.failureFor["model sonnet"] = new RpcError(-32603, "Internal error");

    await assert.rejects(acpApplier(agent).apply(TARGET), (error: unknown) => error instanceof ModelSelectionError && /could not be put back/.test(error.message));
  });
});
