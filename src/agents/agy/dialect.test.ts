import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgyDialect } from "./dialect.ts";

// Verbatim from `agy acp` 1.5.25 under `toolPermission: request-review` (2026-12-05).
const PERMISSION = {
  sessionId: "7d98d93b",
  toolCall: {
    sessionUpdate: "tool_call",
    toolCallId: "call_10470755605865125228",
    name: "run_command",
    status: "pending",
    kind: "execute",
    title: "echo probe > p.txt",
    rawInput: { CommandLine: "echo probe > p.txt", WaitMsBeforeAsync: 5000, toolSummary: "Write probe to p.txt" },
  },
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ],
};

// Verbatim from `agy acp` 1.5.25: its `ask_question` tool, as the form it sends the client.
const QUESTION = {
  sessionId: "d089b283",
  toolCallId: "call_6518796516261167994",
  mode: "form",
  message: "The agent has a question.",
  requestedSchema: {
    type: "object",
    properties: {
      q1: { type: "string", title: "Should the new file be named a.txt or b.txt?", oneOf: [{ const: "1", title: "a.txt" }, { const: "2", title: "b.txt" }] },
      q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Should the new file be named a.txt or b.txt?" },
    },
  },
};

describe("AgyDialect", () => {
  it("declares form elicitation, which is what routes agy's questions to the client", () => {
    assert.deepEqual(new AgyDialect().clientCapabilities, { elicitation: { form: {} } });
  });

  it("reads one question per asked field, by its option labels, and not its free-text field as a second question", () => {
    const { questions } = new AgyDialect().askedQuestions(QUESTION);

    assert.deepEqual(questions, [
      { header: "", question: "Should the new file be named a.txt or b.txt?", options: [{ label: "a.txt" }, { label: "b.txt" }] },
    ]);
  });

  it("answers an option by its number, as agy acted on {q1: \"2\"}", () => {
    const asked = new AgyDialect().askedQuestions(QUESTION);

    assert.deepEqual(asked.content(["b.txt"]), { q1: "2" });
  });

  it("puts any other answer in the question's free-text field, as agy acted on {q1_other: ...}", () => {
    const asked = new AgyDialect().askedQuestions(QUESTION);

    assert.deepEqual(asked.content(["name it c.txt"]), { q1_other: "name it c.txt" });
  });

  it("keeps a question whose name merely ends like a free-text field when no question owns it", () => {
    const form = { requestedSchema: { properties: { mode_other: { type: "string", title: "Which mode?" } } } };

    const asked = new AgyDialect().askedQuestions(form);

    assert.deepEqual(asked.questions.map((question) => question.question), ["Which mode?"]);
    assert.deepEqual(asked.content(["plan"]), { mode_other: "plan" });
  });

  it("reads a permission request from the tool call it embeds, never as a plan exit", () => {
    const { ask, plan } = new AgyDialect().readPermission(PERMISSION);

    assert.deepEqual(ask, { toolTitle: "echo probe > p.txt", toolName: "run_command", isExitPlan: false, options: PERMISSION.options });
    assert.equal(plan, null);
  });
});
