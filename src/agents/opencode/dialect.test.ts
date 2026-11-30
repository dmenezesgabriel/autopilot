import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OpencodeDialect } from "./dialect.ts";

// Verbatim from a real `opencode acp` 2.0.10 request for a write outside the repo.
const PERMISSION = {
  sessionId: "ses_dd400b",
  toolCall: { toolCallId: "call_10d2", title: "/tmp/oc_probe_outside.txt", kind: "edit", status: "pending", locations: [{ path: "/tmp/oc_probe_outside.txt" }], rawInput: { path: "/tmp/oc_probe_outside.txt", content: "hi" } },
  options: [
    { optionId: "once", kind: "allow_once", name: "Allow once" },
    { optionId: "always", kind: "allow_always", name: "Always allow" },
    { optionId: "reject", kind: "reject_once", name: "Reject" },
  ],
};
const RUNNING = { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "in_progress", title: "cat a.txt", rawInput: { command: "cat a.txt" } } };

describe("OpencodeDialect", () => {
  it("declares no client capability: it asks nothing of the client but permissions", () => {
    assert.deepEqual(new OpencodeDialect().clientCapabilities, {});
  });

  it("reads a permission request as an ask that never leaves plan mode", () => {
    const { ask, plan } = new OpencodeDialect().readPermission(PERMISSION);

    assert.deepEqual(ask, { toolTitle: "/tmp/oc_probe_outside.txt", toolName: "/tmp/oc_probe_outside.txt", isExitPlan: false, options: PERMISSION.options });
    assert.equal(plan, null);
  });

  it("reports a command once, however many frames repeat it", () => {
    const dialect = new OpencodeDialect();

    const first = dialect.signalsFrom("session/update", RUNNING);
    const again = dialect.signalsFrom("session/update", RUNNING);

    assert.deepEqual(first, [{ type: "tool_command", toolCallId: "c1", command: "cat a.txt" }]);
    assert.deepEqual(again, []);
  });

  it("does not take a question for something it can answer: opencode sends none over ACP", () => {
    assert.throws(() => new OpencodeDialect().askedQuestions({ message: "which?" }), /opencode.*question.*\{"message":"which\?"\}/);
  });
});
