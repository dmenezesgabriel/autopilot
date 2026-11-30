import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseWorkflow } from "./workflow.ts";

const parse = (yaml: string) => parseWorkflow(`version: 1\n${yaml}`, "autopilot.yaml");

describe("plan.stages", () => {
  it("sends the execute stage's text as the plan follow-up", () => {
    const workflow = parse(`
plan:
  stages:
    plan: {}
    execute: { after: plan, send: "/engineering-mode pick skills, then do it" }
`);
    assert.equal(workflow.planFollowUp, "/engineering-mode pick skills, then do it");
  });

  it("reads follow_up as the same execute stage, so an older file keeps working", () => {
    assert.equal(parse(`plan: { follow_up: "/x" }`).planFollowUp, "/x");
  });

  it("refuses follow_up and stages together, naming both", () => {
    assert.throws(
      () => parse(`plan: { follow_up: "/x", stages: { plan: {} } }`),
      /autopilot\.yaml\.plan: follow_up and stages both say what is sent after the plan; keep stages/,
    );
  });

  it("refuses a stage the engine does not run, naming the ones it does", () => {
    assert.throws(() => parse(`plan: { stages: { review: {} } }`), /plan\.stages\.review: unknown stage; expected one of plan, execute/);
  });

  it("refuses an execute stage that does not come after plan", () => {
    assert.throws(() => parse(`plan: { stages: { plan: {}, execute: {} } }`), /plan\.stages\.execute\.after: expected "plan"/);
    assert.throws(() => parse(`plan: { stages: { plan: {}, execute: { after: execute } } }`), /plan\.stages\.execute\.after: expected "plan" \(execute runs once the plan is approved\), got "execute"/);
  });

  it("refuses a plan stage that waits on another or sends anything, since it runs first", () => {
    assert.throws(() => parse(`plan: { stages: { plan: { after: execute }, execute: { after: plan } } }`), /plan\.stages\.plan: unknown key "after"; expected one of /);
    assert.throws(() => parse(`plan: { stages: { plan: { send: hi } } }`), /plan\.stages\.plan: unknown key "send"/);
  });

  it("refuses an execute stage with no plan stage declared", () => {
    assert.throws(() => parse(`plan: { stages: { execute: { after: plan } } }`), /plan\.stages\.execute\.after: names "plan", which is not declared/);
  });
});

describe("harnesses.<name>.modes.execute", () => {
  it("is read per harness and left out where not named", () => {
    const workflow = parse(`harnesses: { claude: { modes: { execute: auto } }, devin: { model: m } }`);
    assert.deepEqual(workflow.executeModes, { claude: "auto" });
  });

  it("refuses a mode role the engine has no switch for", () => {
    assert.throws(() => parse(`harnesses: { claude: { modes: { plan: x } } }`), /harnesses\.claude\.modes: unknown key "plan"; expected one of execute/);
  });
});
