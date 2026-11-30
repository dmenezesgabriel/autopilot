import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { signalsFrom } from "./signals.ts";

const SESSION = "ses_dd4052402ffe0aU7SnVoDRSocP";
const update = (body: Record<string, unknown>) => ({ sessionId: SESSION, update: body });

// The frames below are verbatim from a real `opencode acp` 2.0.10 session (paths shortened).
const SHELL_PENDING = { sessionUpdate: "tool_call", toolCallId: "call_659a", title: "shell", kind: "execute", status: "pending", locations: [{ path: "/w" }], rawInput: { cwd: "/w" } };
const SHELL_RUNNING = { sessionUpdate: "tool_call_update", toolCallId: "call_659a", status: "in_progress", kind: "execute", title: "cat a.txt", locations: [{ path: "/w" }], rawInput: { command: "cat a.txt", cwd: "/w" } };
const SHELL_DONE = { sessionUpdate: "tool_call_update", toolCallId: "call_659a", status: "completed", content: [{ type: "content", content: { type: "text", text: "hello" } }], rawOutput: { metadata: { exit: 0 } } };
const SHELL_FAILED = { sessionUpdate: "tool_call_update", toolCallId: "call_6a46", status: "failed", kind: "other", title: "question", rawOutput: { error: "The user dismissed this question" } };

describe("opencode signalsFrom", () => {
  it("reads a tool call as started, under the title it first carries", () => {
    assert.deepEqual(signalsFrom("session/update", update(SHELL_PENDING)), [{ type: "tool_started", toolCallId: "call_659a", title: "shell" }]);
  });

  it("reads the command a running tool call carries", () => {
    assert.deepEqual(signalsFrom("session/update", update(SHELL_RUNNING)), [{ type: "tool_command", toolCallId: "call_659a", command: "cat a.txt" }]);
  });

  it("reads a completed or a failed tool call as finished", () => {
    assert.deepEqual(signalsFrom("session/update", update(SHELL_DONE)), [{ type: "tool_finished", toolCallId: "call_659a" }]);
    assert.deepEqual(signalsFrom("session/update", update(SHELL_FAILED)), [{ type: "tool_finished", toolCallId: "call_6a46" }]);
  });

  it("reads message text as the agent's words and ignores an empty chunk", () => {
    const chunk = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

    assert.deepEqual(signalsFrom("session/update", chunk("done")), [{ type: "agent_message", text: "done" }]);
    assert.deepEqual(signalsFrom("session/update", chunk("")), []);
  });

  it("reads a mode change", () => {
    assert.deepEqual(signalsFrom("session/update", update({ sessionUpdate: "current_mode_update", currentModeId: "build" })), [{ type: "mode_changed", mode: "build" }]);
  });

  it("stays quiet on telemetry, catalogues and reasoning", () => {
    for (const sessionUpdate of ["usage_update", "available_commands_update", "config_option_update", "session_info_update", "agent_thought_chunk", "user_message_chunk"]) {
      assert.deepEqual(signalsFrom("session/update", update({ sessionUpdate })), [], sessionUpdate);
    }
  });

  it("surfaces an update nobody has read yet instead of dropping it", () => {
    const params = update({ sessionUpdate: "plan", entries: [] });

    assert.deepEqual(signalsFrom("session/update", params), [{ type: "vendor", method: "session/update:plan", params }]);
  });

  it("surfaces an extension method and ignores other methods", () => {
    assert.deepEqual(signalsFrom("_opencode/x", { a: 1 }), [{ type: "vendor", method: "_opencode/x", params: { a: 1 } }]);
    assert.deepEqual(signalsFrom("session/request_permission", {}), []);
  });
});
