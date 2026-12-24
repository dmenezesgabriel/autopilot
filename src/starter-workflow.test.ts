import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { STARTER_WORKFLOW } from "./starter-workflow.ts";
import { parseWorkflow } from "./workflow.ts";

/** Removes the comment marker from every commented handler example under `on: {}`. */
const uncommentHandlers = (text: string): string => {
  const [before, after] = text.split(/^on: \{\}\n/m);
  if (after === undefined) return text;
  return `${before}on:\n${after.replace(/^#/gm, "")}`;
};

/** Uncomments the finish.checks and session.guards examples to guarantee they stay valid YAML/schema. */
const uncommentInvariants = (text: string): string =>
  text
    .replace(/^  checks: \[\].*\n/m, "  checks:\n")
    .replace(/^  guards: \[\].*\n/m, "  guards:\n")
    .replace(/^  #  - name: (doc-drift|browser-cleanup)/gm, "    - name: $1")
    .replace(/^  #    (command|timeout_seconds|when_changed|restore):/gm, "      $1:");

describe("STARTER_WORKFLOW", () => {
  it("reads as the exact built-in defaults, so init changes nothing until a repository edits it", () => {
    const starter = parseWorkflow(STARTER_WORKFLOW, "autopilot.yaml");
    const minimal = parseWorkflow("version: 1\n", "autopilot.yaml");

    assert.equal(starter.prompt, minimal.prompt);
    assert.equal(starter.runDir, minimal.runDir);
    assert.deepEqual(starter.backlog, minimal.backlog);
    assert.equal(starter.hostCheck, minimal.hostCheck);
    assert.equal(starter.memoryStallPct, minimal.memoryStallPct);
    assert.equal(starter.minFreeGb, minimal.minFreeGb);
    assert.equal(starter.minAvailableGb, minimal.minAvailableGb);
    assert.equal(starter.limitProbe, minimal.limitProbe);
    assert.deepEqual(starter.finish, minimal.finish);
    assert.deepEqual(starter.sessionGuards, minimal.sessionGuards);
    assert.deepEqual(starter.handlers, []);
  });

  it("holds handler examples that are themselves valid once uncommented", () => {
    const workflow = parseWorkflow(uncommentHandlers(STARTER_WORKFLOW), "autopilot.yaml");

    assert.deepEqual(
      workflow.handlers.map((handler) => handler.name),
      ["dont-wait", "take-the-recommended", "iteration_done#0", "loop_halted#0", "fail-over"],
    );
  });

  it("holds pre-finish check and session guard examples that are valid once uncommented", () => {
    const workflow = parseWorkflow(uncommentInvariants(STARTER_WORKFLOW), "autopilot.yaml");

    assert.deepEqual(workflow.finish.checks.map((check) => check.name), ["doc-drift"]);
    assert.deepEqual(workflow.sessionGuards.map((guard) => guard.name), ["browser-cleanup"]);
  });
});
