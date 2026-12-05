import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { signalsFrom } from "./signals.ts";

const update = (fields: Record<string, unknown>): unknown => ({ sessionId: "s", update: fields });

// Verbatim from `agy acp` 1.5.25 (2026-12-05), with the long plan text cut and the home directory renamed.
const COMMAND_STARTED = update({
  sessionUpdate: "tool_call",
  toolCallId: "call_6175189812878340470",
  name: "run_command",
  status: "in_progress",
  kind: "execute",
  title: "sleep 25 && echo slept",
  rawInput: { CommandLine: "sleep 25 && echo slept", NotificationTimeoutSeconds: 60, WaitMsBeforeAsync: 10000, toolSummary: "Run sleep and echo command" },
});
const COMMAND_DONE = update({
  sessionUpdate: "tool_call_update",
  toolCallId: "call_6175189812878340470",
  name: "run_command",
  status: "completed",
  kind: "execute",
  title: "sleep 25 && echo slept",
  rawInput: { CommandLine: "sleep 25 && echo slept", NotificationTimeoutSeconds: 60, WaitMsBeforeAsync: 10000, toolSummary: "Run sleep and echo command" },
  rawOutput: { output: "Duration: 25s\nCommand exited with code 0.\n\nCommand output:\nslept\r\n", exit_code: 0 },
});
const PLAN_WRITTEN = update({
  sessionUpdate: "tool_call",
  toolCallId: "call_319922968773936326",
  name: "write_file",
  status: "in_progress",
  kind: "edit",
  title: "File /home/u/.gemini/antigravity-cli/brain/86b5775a/implementation_plan.md",
  rawInput: {
    ArtifactMetadata: { RequestFeedback: true, Summary: "Implementation plan to create a root .gitignore.", UserFacing: true },
    Content: "# Implementation Plan: Add `.gitignore` and Commit",
    Overwrite: true,
    Path: "/home/u/.gemini/antigravity-cli/brain/86b5775a/implementation_plan.md",
  },
});
const FILE_WRITTEN = update({
  sessionUpdate: "tool_call",
  toolCallId: "call_5382094586071231775",
  name: "write_file",
  status: "in_progress",
  kind: "edit",
  title: "File hello.txt",
  rawInput: { Content: "hi\n", Overwrite: true, Path: "/repo/hello.txt" },
});

describe("agy signalsFrom", () => {
  it("reads a command from the frame that starts its tool call", () => {
    assert.deepEqual(signalsFrom("session/update", COMMAND_STARTED), [
      { type: "tool_started", toolCallId: "call_6175189812878340470", title: "sleep 25 && echo slept" },
      { type: "tool_command", toolCallId: "call_6175189812878340470", command: "sleep 25 && echo slept" },
    ]);
  });

  it("finishes the call on its completed update without reporting the repeated command again", () => {
    assert.deepEqual(signalsFrom("session/update", COMMAND_DONE), [{ type: "tool_finished", toolCallId: "call_6175189812878340470" }]);
  });

  it("proposes the content of a file written for feedback as the plan", () => {
    const signals = signalsFrom("session/update", PLAN_WRITTEN);

    assert.deepEqual(signals[1], { type: "plan_proposed", plan: "# Implementation Plan: Add `.gitignore` and Commit" });
  });

  it("proposes no plan for an ordinary file write", () => {
    assert.deepEqual(signalsFrom("session/update", FILE_WRITTEN), [
      { type: "tool_started", toolCallId: "call_5382094586071231775", title: "File hello.txt" },
    ]);
  });

  it("reads the mode and the agent's words, and drops telemetry", () => {
    assert.deepEqual(signalsFrom("session/update", update({ sessionUpdate: "current_mode_update", currentModeId: "plan" })), [{ type: "mode_changed", mode: "plan" }]);
    assert.deepEqual(signalsFrom("session/update", update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "DONE" } })), [{ type: "agent_message", text: "DONE" }]);
    assert.deepEqual(signalsFrom("session/update", update({ sessionUpdate: "usage_update", used: 11150, size: 1048576 })), []);
  });

  it("surfaces an update nobody has read yet instead of dropping it", () => {
    const params = update({ sessionUpdate: "plan", entries: [] });

    assert.deepEqual(signalsFrom("session/update", params), [{ type: "vendor", method: "session/update:plan", params }]);
  });
});
