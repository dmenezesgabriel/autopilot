import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CLAUDE_PROFILE } from "../claude/profile.ts";
import { DEVIN_PROFILE } from "../devin/profile.ts";
import { OPENCODE_PROFILE } from "./profile.ts";

const inline = (env: Record<string, string>): unknown => JSON.parse(env["OPENCODE_CONFIG_CONTENT"] ?? "null");

describe("opencode launchEnv", () => {
  it("denies the question tool, which opencode dismisses under ACP and then cancels the turn (measured on 2.0.10)", () => {
    assert.deepEqual(inline(OPENCODE_PROFILE.launchEnv({})), { permission: { question: "deny" } });
  });

  it("keeps the inline config the operator already set, adding only the denial", () => {
    const inherited = { OPENCODE_CONFIG_CONTENT: '{"model":"x/y","permission":{"bash":"ask"}}' };
    assert.deepEqual(inline(OPENCODE_PROFILE.launchEnv(inherited)), { model: "x/y", permission: { bash: "ask", question: "deny" } });
  });

  it("refuses an inherited inline config it cannot add a denial to, naming the value", () => {
    assert.throws(() => OPENCODE_PROFILE.launchEnv({ OPENCODE_CONFIG_CONTENT: "{oops" }), /OPENCODE_CONFIG_CONTENT: expected a JSON object, got "\{oops"/);
    assert.throws(() => OPENCODE_PROFILE.launchEnv({ OPENCODE_CONFIG_CONTENT: '{"permission":"allow"}' }), /OPENCODE_CONFIG_CONTENT.permission: expected an object, got "allow"/);
  });
});

describe("launchEnv of the harnesses whose questions are answered", () => {
  it("adds nothing for claude and devin, which send the question to the client", () => {
    assert.deepEqual(CLAUDE_PROFILE.launchEnv({}), {});
    assert.deepEqual(DEVIN_PROFILE.launchEnv({}), {});
  });
});

describe("questionsByTool", () => {
  it("is set only for the harness whose own question tool nobody can answer", () => {
    assert.equal(OPENCODE_PROFILE.questionsByTool, true);
    assert.equal(CLAUDE_PROFILE.questionsByTool, false);
    assert.equal(DEVIN_PROFILE.questionsByTool, false);
  });
});

