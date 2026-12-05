import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CLAUDE_PROFILE } from "./claude/profile.ts";
import { DEVIN_PROFILE } from "./devin/profile.ts";
import { AGY_PROFILE } from "./agy/profile.ts";
import { OPENCODE_PROFILE } from "./opencode/profile.ts";
import { AGENT_NAMES, profileFor } from "./index.ts";

describe("agent profiles and the account probe", () => {
  it("lets only Claude's waits end by a probe of the Claude accounts", () => {
    assert.equal(CLAUDE_PROFILE.usesClaudeAccounts, true);
    assert.equal(DEVIN_PROFILE.usesClaudeAccounts, false);
  });

  it("probes the accounts no faster than cam polls them, for both agents", () => {
    assert.equal(CLAUDE_PROFILE.timing.limitProbeMs, 60_000);
    assert.equal(DEVIN_PROFILE.timing.limitProbeMs, 60_000);
  });

  it("does not read opencode's waits through the Claude accounts, and probes no shell it does not have", () => {
    assert.equal(OPENCODE_PROFILE.usesClaudeAccounts, false);
    assert.equal(OPENCODE_PROFILE.probesShellLiveness, false);
  });

  it("gives opencode no plan exit, so its plan turn ends the turn, and leaves plan mode into build", () => {
    assert.equal(OPENCODE_PROFILE.exitPlan, null);
    assert.equal(OPENCODE_PROFILE.bypassMode, "build");
    assert.notEqual(CLAUDE_PROFILE.exitPlan, null);
    assert.notEqual(DEVIN_PROFILE.exitPlan, null);
  });

  it("gives agy no plan exit and no shell to probe, carries out a plan in `default`, and reads no limit it has not seen", () => {
    assert.equal(AGY_PROFILE.exitPlan, null);
    assert.equal(AGY_PROFILE.bypassMode, "default");
    assert.equal(AGY_PROFILE.probesShellLiveness, false);
    assert.equal(AGY_PROFILE.usesClaudeAccounts, false);
    assert.equal(AGY_PROFILE.classifyError({ message: "429 RESOURCE_EXHAUSTED" }, new Date()), null);
  });

  it("names every profile for `--agent`, and finds each by its name", () => {
    assert.deepEqual([...AGENT_NAMES], ["claude", "devin", "opencode", "agy"]);
    for (const name of AGENT_NAMES) assert.equal(profileFor(name).name, name);
  });
});
