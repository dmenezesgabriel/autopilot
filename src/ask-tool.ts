import type { Question, QuestionOption } from "./agent-dialect.ts";
import type { McpTool } from "./mcp-http-server.ts";

export const ASK_TOOL_NAME = "ask_orchestrator";

const DESCRIPTION =
  "Ask the orchestrator one or more multiple-choice questions and wait for its answers. Use this instead of asking the user, " +
  "whenever a decision is not yours to make (scope, priorities, ambiguous requirements). Mark the option you recommend " +
  "with (Recommended) at the end of its label and put it first. Do not guess through an ambiguity.";

const INPUT_SCHEMA = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      description: "The questions to ask, answered together.",
      items: {
        type: "object",
        properties: {
          question: { type: "string", description: "The complete question." },
          header: { type: "string", description: "A short label for the question (optional)." },
          options: {
            type: "array",
            description: "The choices; the orchestrator may also answer in its own words.",
            items: {
              type: "object",
              properties: { label: { type: "string" }, description: { type: "string" } },
              required: ["label"],
            },
          },
        },
        required: ["question", "options"],
      },
    },
  },
  required: ["questions"],
};

/**
 * The `ask_orchestrator` tool for a harness whose own question tool nobody can answer (opencode). It feeds
 * the loop's one question path, so the question reaches the orchestrator as `needs_answer` exactly as a Claude
 * or Devin question does, and the answer goes back to the model as the tool's result.
 *
 * @example
 * const tool = askOrchestratorTool((questions) => mailbox.askQuestions(questions));
 * await tool.run({ questions: [{ question: "A or B?", options: [{ label: "A" }, { label: "B" }] }] });
 * // => 'The orchestrator answered: "A or B?"="A".'
 */
export function askOrchestratorTool(ask: (questions: Question[]) => Promise<string[]>): McpTool {
  return {
    name: ASK_TOOL_NAME,
    description: DESCRIPTION,
    inputSchema: INPUT_SCHEMA,
    run: async (args) => {
      const questions = parseQuestions(args);
      const answers = await ask(questions);
      return `The orchestrator answered: ${questions.map((q, at) => `${JSON.stringify(q.question)}=${JSON.stringify(answers[at] ?? "")}`).join(", ")}.`;
    },
  };
}

function parseQuestions(args: unknown): Question[] {
  const list = (args as { questions?: unknown } | null)?.questions;
  if (!Array.isArray(list) || list.length === 0) fail("questions", "a non-empty list", list);
  return list.map((entry, at) => parseQuestion(entry, `questions[${at}]`));
}

function parseQuestion(entry: unknown, where: string): Question {
  const { question, header, options } = (entry ?? {}) as Record<string, unknown>;
  const text = nonEmpty(question, `${where}.question`);
  if (!Array.isArray(options) || options.length === 0) fail(`${where}.options`, "at least one option", options);
  const shown = header === undefined ? text : nonEmpty(header, `${where}.header`);
  return { header: shown, question: text, options: options.map((option, at) => parseOption(option, `${where}.options[${at}]`)) };
}

function parseOption(entry: unknown, where: string): QuestionOption {
  const { label, description } = (entry ?? {}) as Record<string, unknown>;
  const option: QuestionOption = { label: nonEmpty(label, `${where}.label`) };
  if (description !== undefined) option.description = nonEmpty(description, `${where}.description`);
  return option;
}

function nonEmpty(value: unknown, where: string): string {
  if (typeof value === "string" && value !== "") return value;
  return fail(where, "a non-empty string", value);
}

function fail(where: string, expected: string, got: unknown): never {
  throw new Error(`${where}: expected ${expected}, got ${JSON.stringify(got)}`);
}
