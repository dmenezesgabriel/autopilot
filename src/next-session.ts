import { describeChoice, resolveChoice, type ChoiceOverride, type HarnessDefaults } from "./agent-choice.ts";
import { AGENT_NAMES, DEFAULT_AGENT } from "./agents/index.ts";
import { indexInChain, pickInChain, type FallbackChain } from "./rotation.ts";
import type { RunDir } from "./run-dir.ts";

/** What an override says, field by field, for a person: "harness devin, model swe-2-high". */
export function describeOverride(override: ChoiceOverride): string {
  const said = [
    override.agent && `harness ${override.agent}`,
    override.model && `model ${override.model}`,
    override.effort && `effort ${override.effort}`,
  ].filter(Boolean);
  return said.length === 0 ? "nothing" : said.join(", ");
}

/**
 * What the next session will run on, worked out the way the loop works it out between iterations: the
 * workflow as it is now plus `choice.json` as it is now, through the same `resolveChoice`, then the
 * fallback chain and `rotation.json` the same way `run` applies them. The journal cannot answer this,
 * because it only records what earlier sessions ran on, and an `autopilot use`, a limit mark or an
 * edit to the workflow made since then is in no event until the next iteration begins. A file the loop
 * would refuse is said so, because the loop then keeps its current choice.
 *
 * @example
 * await describeNextSession(runDir, workflow);
 * // => ["next session: devin, model swe-2-high, effort default",
 * //     "  override in choice.json (harness devin, model swe-2-high); `autopilot use --reset` returns it to the workflow"]
 */
export async function describeNextSession(
  runDir: RunDir,
  workflow: HarnessDefaults & { fallback?: FallbackChain | null },
): Promise<string[]> {
  let override: ChoiceOverride | null;
  try {
    override = await runDir.readChoice();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [`next session: the current choice stays, because ${reason}`];
  }
  const choice = resolveChoice(override, workflow, DEFAULT_AGENT);
  if (!AGENT_NAMES.includes(choice.agent)) {
    return [`next session: the current choice stays, because harness "${choice.agent}" is not one of ${AGENT_NAMES.join(", ")}`];
  }
  const source = override === null ? " (from the workflow)" : "";
  const lines = [`next session: ${describeChoice(choice)}${source}`];
  if (override !== null) {
    lines.push(`  override in choice.json (${describeOverride(override)}); \`autopilot use --reset\` returns it to the workflow`);
  }
  return [...lines, ...(await fallbackLines(runDir, workflow.fallback ?? null, choice))];
}

/**
 * What the fallback chain does to the resolved choice, when it does anything: a marked element is
 * rotated past, and a chain entirely marked is waited out on the soonest, exactly as `run` applies it.
 */
async function fallbackLines(
  runDir: RunDir,
  fb: FallbackChain | null,
  choice: { agent: string; model: string | null; effort: string | null },
): Promise<string[]> {
  if (fb === null || indexInChain(fb.chain, choice) === -1) return [];
  let limited: Record<string, string>;
  try {
    limited = (await runDir.readRotation()).limited;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return [`  fallback: the chain cannot be read, so nothing rotates: ${reason}`];
  }
  const pick = pickInChain(fb, choice, limited, new Date());
  if (pick.kind === "keep") return [];
  if (pick.kind === "wait") {
    return [`  fallback: every chain choice is marked limited; it waits for ${pick.wakeAt}, then runs ${describeChoice(pick.choice)}`];
  }
  return [`  fallback: marked choices are skipped; the session runs on ${describeChoice(pick.choice)}`];
}
