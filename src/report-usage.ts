import type { IterationRecord } from "./report-iterations.ts";
import type { TokenCounts, TranscriptModelUsage, TranscriptStats } from "./transcript-stats.ts";

/** Aggregated transcript usage for one `(harness, model)` pair across matched sessions. */
export type ModelUsage = {
  harness: string;
  model: string;
  prompts: number;
  promptsWithUsage: number;
  turnMs: number;
  tokens: TokenCounts;
  skills: Record<string, number>;
};

/** Total invocations of one skill on one harness. */
export type SkillTotal = { harness: string; skill: string; count: number };

/** Per-model usage, skills, and Claude session cost summarized across a report's sessions. */
export type UsageSummary = {
  byModel: ModelUsage[];
  sessionsWithSkill: number;
  topSkills: SkillTotal[];
  claudeCostUsd: number;
};

/** An empty usage summary for journals with no matched events or transcripts. */
export const EMPTY_USAGE: UsageSummary = {
  byModel: [],
  sessionsWithSkill: 0,
  topSkills: [],
  claudeCostUsd: 0,
};

const TOP_SKILLS_LIMIT = 10;

const emptyTokens = (): TokenCounts => ({
  freshInputTokens: 0,
  outputTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  thoughtTokens: 0,
});

function addTokens(target: TokenCounts, delta: TokenCounts): void {
  target.freshInputTokens += delta.freshInputTokens;
  target.outputTokens += delta.outputTokens;
  target.cachedReadTokens += delta.cachedReadTokens;
  target.cachedWriteTokens += delta.cachedWriteTokens;
  target.thoughtTokens += delta.thoughtTokens;
}

function mergeSkills(target: Record<string, number>, source: Record<string, number>): number {
  let total = 0;
  for (const [skill, count] of Object.entries(source)) {
    target[skill] = (target[skill] ?? 0) + count;
    total += count;
  }
  return total;
}

function bucketFor(buckets: Map<string, ModelUsage>, harness: string, model: string): ModelUsage {
  const key = `${harness}\0${model}`;
  const existing = buckets.get(key);
  if (existing !== undefined) return existing;
  const created: ModelUsage = {
    harness,
    model,
    prompts: 0,
    promptsWithUsage: 0,
    turnMs: 0,
    tokens: emptyTokens(),
    skills: {},
  };
  buckets.set(key, created);
  return created;
}

function mergeModelEntry(
  buckets: Map<string, ModelUsage>,
  skillTotals: Map<string, SkillTotal>,
  harness: string,
  model: string,
  entry: TranscriptModelUsage,
): number {
  const bucket = bucketFor(buckets, harness, model);
  bucket.prompts += entry.prompts;
  bucket.promptsWithUsage += entry.promptsWithUsage;
  bucket.turnMs += entry.turnMs;
  addTokens(bucket.tokens, entry.tokens);
  for (const [skill, count] of Object.entries(entry.skills)) {
    const key = `${harness}\0${skill}`;
    const total = skillTotals.get(key) ?? { harness, skill, count: 0 };
    total.count += count;
    skillTotals.set(key, total);
  }
  return mergeSkills(bucket.skills, entry.skills);
}

/**
 * Sums per-model prompts, turn duration, normalized tokens, skills, and Claude session cost
 * over the unique transcripts matched by `rows`.
 */
export function usageOf(
  rows: readonly Pick<IterationRecord, "sessionId" | "agent">[],
  transcripts: ReadonlyMap<string, TranscriptStats>,
): UsageSummary {
  const seenSessions = new Set<string>();
  const buckets = new Map<string, ModelUsage>();
  const skillTotals = new Map<string, SkillTotal>();
  let sessionsWithSkill = 0;
  let claudeCostUsd = 0;

  for (const row of rows) {
    if (row.sessionId === null || seenSessions.has(row.sessionId)) continue;
    const stats = transcripts.get(row.sessionId);
    if (stats === undefined) continue;
    seenSessions.add(row.sessionId);
    const harness = stats.agent ?? row.agent ?? "unknown";
    if (harness === "claude") claudeCostUsd += stats.costUsd ?? 0;
    let sessionSkills = 0;
    for (const [model, entry] of Object.entries(stats.byModel)) {
      sessionSkills += mergeModelEntry(buckets, skillTotals, harness, model, entry);
    }
    if (sessionSkills > 0) sessionsWithSkill += 1;
  }

  const byModel = [...buckets.values()].sort(
    (a, b) =>
      b.tokens.freshInputTokens + b.tokens.outputTokens - (a.tokens.freshInputTokens + a.tokens.outputTokens) ||
      b.prompts - a.prompts ||
      a.harness.localeCompare(b.harness) ||
      a.model.localeCompare(b.model),
  );
  const topSkills = [...skillTotals.values()]
    .sort((a, b) => b.count - a.count || a.harness.localeCompare(b.harness) || a.skill.localeCompare(b.skill))
    .slice(0, TOP_SKILLS_LIMIT);

  return {
    byModel,
    sessionsWithSkill,
    topSkills,
    claudeCostUsd: Math.round(claudeCostUsd * 100) / 100,
  };
}

function formatTokens(count: number): string {
  if (count >= 1_000_000_000) return `${(count / 1e9).toFixed(2)}B`;
  if (count >= 1_000_000) return `${(count / 1e6).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1e3).toFixed(1)}k`;
  return String(count);
}

/** Plain-text per-model usage table and footers, or empty when no transcript reported model usage. */
export function usageLines(usage: UsageSummary): string[] {
  if (usage.byModel.length === 0) return [];
  const harnessWidth = Math.max("harness".length, ...usage.byModel.map((row) => row.harness.length));
  const modelWidth = Math.max("model".length, ...usage.byModel.map((row) => row.model.length));
  const header = [
    "harness".padEnd(harnessWidth),
    "model".padEnd(modelWidth),
    "prompts".padStart(7),
    "w/use".padStart(6),
    "turn_h".padStart(7),
    "fresh_in".padStart(9),
    "cached_r".padStart(9),
    "cached_w".padStart(9),
    "out".padStart(8),
    "thought".padStart(8),
  ].join(" ");
  const rows = usage.byModel.map((row) =>
    [
      row.harness.padEnd(harnessWidth),
      row.model.padEnd(modelWidth),
      String(row.prompts).padStart(7),
      String(row.promptsWithUsage).padStart(6),
      (row.turnMs / 3_600_000).toFixed(1).padStart(7),
      formatTokens(row.tokens.freshInputTokens).padStart(9),
      formatTokens(row.tokens.cachedReadTokens).padStart(9),
      formatTokens(row.tokens.cachedWriteTokens).padStart(9),
      formatTokens(row.tokens.outputTokens).padStart(8),
      formatTokens(row.tokens.thoughtTokens).padStart(8),
    ].join(" "),
  );
  const lines = ["usage by model:", header, ...rows];
  if (usage.sessionsWithSkill > 0) {
    const top = usage.topSkills.map((item) => `${item.harness}/${item.skill} (${item.count})`).join(", ");
    lines.push(`skills: ${usage.sessionsWithSkill} session(s); top: ${top}`);
  }
  if (usage.claudeCostUsd > 0) {
    lines.push(`claude session cost (API list price): $${usage.claudeCostUsd.toFixed(2)}`);
  }
  return lines;
}
