import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Question } from "./agent-dialect.ts";
import { askOrchestratorTool } from "./ask-tool.ts";

class FakeOrchestrator {
  asked: Question[][] = [];
  constructor(private readonly answers: string[]) {}
  ask = async (questions: Question[]): Promise<string[]> => {
    this.asked.push(questions);
    return this.answers;
  };
}

const ARGS = {
  questions: [
    { header: "Scope", question: "T4c alone, or T4c plus T5?", options: [{ label: "T4c only (Recommended)", description: "one task per session" }, { label: "Both" }] },
  ],
};

describe("ask_orchestrator", () => {
  it("passes the questions to the orchestrator as the loop's own question type and returns what it answered", async () => {
    const orchestrator = new FakeOrchestrator(["Both"]);
    const tool = askOrchestratorTool(orchestrator.ask);

    const text = await tool.run(ARGS);

    assert.deepEqual(orchestrator.asked, [[{ header: "Scope", question: "T4c alone, or T4c plus T5?", options: [{ label: "T4c only (Recommended)", description: "one task per session" }, { label: "Both" }] }]]);
    assert.equal(text, 'The orchestrator answered: "T4c alone, or T4c plus T5?"="Both".');
  });

  it("takes the header from the question when the model leaves it out", async () => {
    const orchestrator = new FakeOrchestrator(["A"]);
    const tool = askOrchestratorTool(orchestrator.ask);

    await tool.run({ questions: [{ question: "A or B?", options: [{ label: "A" }, { label: "B" }] }] });

    assert.equal(orchestrator.asked[0]?.[0]?.header, "A or B?");
  });

  it("names the offending value and the expected shape when the arguments are wrong", async () => {
    const tool = askOrchestratorTool(new FakeOrchestrator([]).ask);

    await assert.rejects(tool.run({}), /questions: expected a non-empty list, got undefined/);
    await assert.rejects(tool.run({ questions: [{ question: "Q", options: [] }] }), /questions\[0\]\.options: expected at least one option, got \[\]/);
    await assert.rejects(tool.run({ questions: [{ question: "Q", options: [{ label: 3 }] }] }), /questions\[0\]\.options\[0\]\.label: expected a non-empty string, got 3/);
  });

  it("describes itself so a model asks here whenever it would ask the user", () => {
    const tool = askOrchestratorTool(new FakeOrchestrator([]).ask);

    assert.equal(tool.name, "ask_orchestrator");
    assert.match(tool.description, /instead of asking the user/);
  });
});
