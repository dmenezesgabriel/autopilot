import { ModelSelectionError } from "./acp-agent.ts";
import type { ChoiceApplier } from "./chain-session.ts";
import { RpcError } from "./json-rpc.ts";
import { messageOf } from "./error-message.ts";

/** The part of a live agent a switch needs; `AcpAgent` satisfies it. */
export interface ModelSelector {
  currentModel(): string | null;
  currentEffort(): string | null;
  selectModel(model: string): Promise<string>;
  selectEffort(effort: string): Promise<string>;
}

type Setting = { model: string | null; effort: string | null };

/**
 * Runs the live session on a choice, asking only for what the choice names. A refusal (a model the agent
 * does not offer, an error reply) is reported as text; when the model had already taken, the previous
 * choice is put back first, because a model that took while its effort was refused would leave the session
 * running on something the loop does not believe it runs on. A dead channel is not a refusal and is left to
 * the crash path; a choice that cannot be put back leaves the session in an unknown state, raised as a
 * model-selection error so the session ends in a halt, never absorbed. A choice that names no model or
 * effort leaves that setting as the agent has it, which is what null means everywhere in a choice.
 *
 * @example
 * await acpApplier(agent).apply({ agent: "devin", model: "swe-2-flash-high", effort: null }); // => null
 */
export function acpApplier(agent: ModelSelector): ChoiceApplier {
  return { apply: (choice) => applyOrRestore(agent, choice) };
}

async function applyOrRestore(agent: ModelSelector, choice: Setting): Promise<string | null> {
  const before: Setting = { model: agent.currentModel(), effort: agent.currentEffort() };
  let modelTook = false;
  try {
    if (choice.model !== null) {
      await agent.selectModel(choice.model);
      modelTook = true;
    }
    if (choice.effort !== null) await agent.selectEffort(choice.effort);
    return null;
  } catch (error) {
    if (!(error instanceof ModelSelectionError || error instanceof RpcError)) throw error;
    // Only a model that took leaves something to put back: a refused first step changed nothing, and
    // re-selecting the id the agent runs could itself be refused, which would turn a benign refusal fatal.
    if (modelTook) await restore(agent, before, error);
    return error.message;
  }
}

async function restore(agent: ModelSelector, before: Setting, refusal: Error): Promise<void> {
  try {
    if (before.model !== null) await agent.selectModel(before.model);
    if (before.effort !== null) await agent.selectEffort(before.effort);
  } catch (error) {
    const why = messageOf(error);
    throw new ModelSelectionError(
      `the session could not be put back on model ${before.model}, effort ${before.effort} after "${refusal.message}": ${why}`,
    );
  }
}
