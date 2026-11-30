import { asObject, fail, onlyKeys, optionalText, type Obj } from "./shape.ts";

/** The stages the engine runs, in the one order it runs them: plan mode first, then the approved plan is carried out. */
export const STAGE_NAMES = ["plan", "execute"] as const;

/**
 * What `plan:` decides: the text the approved plan is sent under once the session has switched to its
 * execute mode. Null leaves plan approval to the agent's own exit.
 */
export type PlanStages = { send: string | null };

/**
 * Reads the `plan:` section: either `stages:` (the explicit form) or the older `follow_up:`, which is the
 * execute stage's `send` alone. The order is enforced here, so a file cannot declare a graph the engine
 * would not run: `execute` must name `plan` in `after`, and `plan` has no predecessor.
 *
 * @example
 * parsePlanStages({ stages: { plan: {}, execute: { after: "plan", send: "/engineering-mode" } } }, "autopilot.yaml.plan");
 * // => { send: "/engineering-mode" }
 */
export function parsePlanStages(plan: Obj, where: string): PlanStages {
  if (plan["stages"] === undefined) return { send: optionalText(plan, "follow_up", where) };
  if (plan["follow_up"] !== undefined) {
    throw new Error(`${where}: follow_up and stages both say what is sent after the plan; keep stages`);
  }
  const stages = asObject(plan["stages"], `${where}.stages`);
  for (const name of Object.keys(stages)) {
    if (!STAGE_NAMES.some((known) => known === name)) {
      throw new Error(`${where}.stages.${name}: unknown stage; expected one of ${STAGE_NAMES.join(", ")}`);
    }
  }
  const planStage = stageOf(stages, "plan", [], where);
  const executeStage = stageOf(stages, "execute", ["after", "send"], where);
  if (executeStage === null) return { send: null };
  checkAfterPlan(executeStage, planStage !== null, `${where}.stages.execute`);
  return { send: optionalText(executeStage, "send", `${where}.stages.execute`) };
}

function stageOf(stages: Obj, name: string, keys: readonly string[], where: string): Obj | null {
  if (stages[name] === undefined) return null;
  const at = `${where}.stages.${name}`;
  const stage = asObject(stages[name] ?? {}, at);
  onlyKeys(stage, keys, at);
  return stage;
}

function checkAfterPlan(execute: Obj, planDeclared: boolean, where: string): void {
  const after = execute["after"];
  if (after !== "plan") fail(`${where}.after`, '"plan" (execute runs once the plan is approved)', after);
  if (!planDeclared) throw new Error(`${where}.after: names "plan", which is not declared; add "plan: {}" under stages`);
}
