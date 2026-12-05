import type { AgentDialect, AskedQuestions, PermissionOption, Question, ReadPermission } from "../../agent-dialect.ts";
import type { AgentSignal } from "../../agent-signal.ts";
import { signalsFrom } from "./signals.ts";

type FieldOption = { const: string; title?: string };
type FormField = { title?: string; oneOf?: FieldOption[] };
type ElicitationParams = { requestedSchema?: { properties?: Record<string, FormField> } };
type PermissionParams = {
  toolCall?: { title?: string; name?: string };
  options?: PermissionOption[];
};

/** agy pairs each question with a free-text field named after it with this suffix. */
const OTHER_SUFFIX = "_other";

/** One asked question: its form field, the field its free-text answer goes in, and its options. */
type AskedField = { key: string; otherKey: string | null; field: FormField };

/**
 * `agy acp`'s wire shapes, as measured on 1.5.25. Form elicitation is declared, and agy's `ask_question` tool
 * then reaches the client as an `elicitation/create` form: each question is a field whose options are numbered
 * (`const` "1", "2", with the label as `title`), next to a free-text field named `<question>_other`; an answer
 * of `{q1: "2"}` and one of `{q1_other: "name it c.txt"}` were both acted on. A permission request embeds the
 * whole tool call, so nothing needs remembering, and its options are `allow` (allow_once) and `deny`
 * (reject_once). agy has no plan-exit request: a plan turn ends the turn, which the profile says by having no
 * plan-exit options.
 */
export class AgyDialect implements AgentDialect {
  readonly clientCapabilities = { elicitation: { form: {} } };

  askedQuestions(params: unknown): AskedQuestions {
    const fields = askedFields(params as ElicitationParams);
    return {
      questions: fields.map(questionOf),
      content: (answers) => Object.fromEntries(fields.map((asked, index) => answerOf(asked, answers[index] ?? ""))),
    };
  }

  readPermission(params: unknown): ReadPermission {
    const { toolCall, options } = params as PermissionParams;
    const title = toolCall?.title ?? "";
    return {
      ask: { toolTitle: title, toolName: toolCall?.name ?? title, isExitPlan: false, options: options ?? [] },
      plan: null,
    };
  }

  signalsFrom(method: string, params: unknown): AgentSignal[] {
    return signalsFrom(method, params);
  }
}

/** The questions of a form, in order: every field that is not another field's free-text answer. */
function askedFields(form: ElicitationParams): AskedField[] {
  const properties = form.requestedSchema?.properties ?? {};
  const keys = Object.keys(properties);
  const isOther = (key: string): boolean => key.endsWith(OTHER_SUFFIX) && keys.includes(key.slice(0, -OTHER_SUFFIX.length));
  return keys
    .filter((key) => !isOther(key))
    .map((key) => ({ key, otherKey: keys.includes(key + OTHER_SUFFIX) ? key + OTHER_SUFFIX : null, field: properties[key] ?? {} }));
}

function questionOf({ field }: AskedField): Question {
  const options = (field.oneOf ?? []).map((option) => ({ label: option.title ?? option.const }));
  return { header: "", question: field.title ?? "", options };
}

/** An option's label is sent as its number; any other text goes in the question's free-text field. */
function answerOf({ key, otherKey, field }: AskedField, answer: string): [string, string] {
  const chosen = (field.oneOf ?? []).find((option) => (option.title ?? option.const) === answer);
  if (chosen) return [key, chosen.const];
  return [otherKey ?? key, answer];
}
