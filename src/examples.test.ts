import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { describe, it } from "node:test";
import { loadWorkflow, type Workflow } from "./workflow.ts";

const DIR = new URL("../examples/", import.meta.url).pathname;
const load = (name: string): Promise<Workflow> => loadWorkflow(`${DIR}${name}.yaml`, true);
const NAMES = readdirSync(DIR).filter((file) => file.endsWith(".yaml")).map((file) => file.slice(0, -5));

describe("the shipped examples", () => {
  it("are there, so a repository has something to start from", () => {
    assert.deepEqual(NAMES.sort(), ["command-backlog", "devin-chain", "failover", "guardrails", "invariants-and-guards", "minimal"]);
  });

  it("each read without error, so a typo in one never ships", async () => {
    for (const name of NAMES) assert.ok((await load(name)).wake.length > 0, name);
  });
});

describe("the minimal example", () => {
  it("picks a harness and its model and effort, and leaves the rest at the defaults", async () => {
    const workflow = await load("minimal");

    assert.equal(workflow.harness, "claude");
    assert.deepEqual(workflow.harnesses["claude"], { model: "sonnet", effort: "high", command: null });
    assert.deepEqual(workflow.handlers, []);
  });
});

describe("the guardrails example", () => {
  it("states rules, waits for a wrapped job, and has three handlers: a reply rule, a report and a page", async () => {
    const workflow = await load("guardrails");

    assert.equal(workflow.rules.length, 2);
    assert.equal(workflow.leftover.rules.length, 2);
    assert.equal(workflow.leftover.wrappers[0]?.program, "jobq");
    assert.deepEqual(workflow.handlers.map((handler) => handler.event), ["needs_reply", "iteration_done", "loop_halted"]);
  });
});

describe("the failover example", () => {
  it("has each harness's own settings and a fallback chain that rotates between them on a limit", async () => {
    const workflow = await load("failover");

    assert.equal(workflow.harnesses["devin"]?.command, "devin");
    assert.equal(workflow.limitProbe, "cam");
    assert.deepEqual(workflow.fallback?.chain, [
      { agent: "claude", model: "sonnet", effort: "high" },
      { agent: "devin", model: "swe-2-high", effort: null },
    ]);
  });
});

describe("the devin-chain example", () => {
  it("has a chain of two models of one harness, so a limit moves the running session in place", async () => {
    const workflow = await load("devin-chain");

    assert.deepEqual(workflow.fallback?.chain, [
      { agent: "devin", model: "swe-2-high", effort: null },
      { agent: "devin", model: "deepseek-v4-1-flash-1017-high", effort: null },
    ]);
    assert.equal(workflow.fallback?.minWaitMs, 10 * 60_000);
  });
});

describe("the command-backlog example", () => {
  it("takes its next row from a command and does not wait for the host", async () => {
    const workflow = await load("command-backlog");

    assert.deepEqual(workflow.backlog, { source: "command", command: "ls todo | head -1", timeoutMs: 30_000 });
    assert.equal(workflow.hostCheck, false);
  });
});

describe("the invariants-and-guards example", () => {
  it("declares pre-finish checks, crash-safe session guards, reap exemptions, and explicit defaults", async () => {
    const workflow = await load("invariants-and-guards");

    assert.deepEqual(workflow.env, { CHECK_STRICT: "1" });
    assert.equal(workflow.finish.maxRetries, 2);
    assert.deepEqual(workflow.finish.checks.map((c) => c.name), ["doc-drift"]);
    assert.deepEqual(workflow.sessionGuards.map((g) => g.name), ["browser-cleanup", "device-baseline"]);
    assert.equal(workflow.reapIgnore.length, 1);
    assert.equal(workflow.handlers[0]?.name, "review-ship");
  });
});
