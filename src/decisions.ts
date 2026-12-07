import type { JournalEvent } from "./journal-summary.ts";

/** One operator decision (`answer_received` or `reply_received`) paired with the prompt and row it resolved. */
export type DecisionRecord = {
  at: string;
  id: string;
  kind: "answer" | "reply";
  row: string;
  prompt: string;
  answer: unknown;
  why: string | null;
};

const PROMPT_LIMIT = 200;
const DEFAULT_LAST = 15;

function compact(text: string, maxChars: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length <= maxChars ? single : `${single.slice(0, maxChars - 1)}…`;
}

function promptFromQuestion(event: JournalEvent): string {
  const raw = event["questions"];
  if (!Array.isArray(raw)) return "";
  const parts = raw.map((entry: Record<string, unknown>) => {
    const header = typeof entry["header"] === "string" ? entry["header"].trim() : "";
    const question = typeof entry["question"] === "string" ? entry["question"].trim() : "";
    return header && question ? `${header}: ${question}` : (question || header);
  }).filter(Boolean);
  return compact(parts.join("; "), PROMPT_LIMIT);
}

function promptFromReply(event: JournalEvent): string {
  const why = typeof event["why"] === "string" ? event["why"].trim() : "";
  const msg = typeof event["lastMessage"] === "string" ? event["lastMessage"].trim() : "";
  const combined = why && msg ? `[${why}] ${msg}` : (msg || why);
  return compact(combined, PROMPT_LIMIT);
}

/** Extracts every operator-supplied answer and reply from `events.jsonl`, paired with its prompt and row. */
export function extractDecisions(events: readonly JournalEvent[]): DecisionRecord[] {
  const records: DecisionRecord[] = [];
  const prompts = new Map<string, string>();
  let currentRow = "";

  for (const event of events) {
    if (event.type === "iteration_started") {
      currentRow = String(event["row"] ?? "");
      continue;
    }
    const id = typeof event["id"] === "string" ? event["id"] : "";
    if (event.type === "needs_answer" && id !== "") {
      prompts.set(id, promptFromQuestion(event));
      continue;
    }
    if (event.type === "needs_reply" && id !== "") {
      prompts.set(id, promptFromReply(event));
      continue;
    }
    if (event.type !== "answer_received" && event.type !== "reply_received") continue;
    const why = typeof event["why"] === "string" && event["why"].trim() !== "" ? event["why"].trim() : null;
    records.push({
      at: String(event.at ?? ""),
      id,
      kind: event.type === "answer_received" ? "answer" : "reply",
      row: currentRow,
      prompt: prompts.get(id) ?? "",
      answer: event["answer"] ?? null,
      why,
    });
    prompts.delete(id);
  }
  return records;
}

function queryTokens(query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  if (trimmed === "") return [];
  const words = [...new Set(trimmed.split(/\s+/).filter((token) => token.length >= 2))];
  return words.length > 0 ? words : [trimmed];
}

function scoreMatch(record: DecisionRecord, tokens: readonly string[]): number {
  const why = (record.why ?? "").toLowerCase();
  const haystack = `${record.row} ${why} ${record.prompt} ${JSON.stringify(record.answer)}`.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    if (!haystack.includes(token)) continue;
    score += 1;
    if (why.includes(token)) score += 0.5;
  }
  return score;
}

/**
 * Filters and ranks operator decisions by row and/or keyword overlap, returning at most `last` hits (default 15).
 * Without a query, returns the newest decisions first.
 */
export function searchDecisions(
  records: readonly DecisionRecord[],
  options: { query?: string; row?: string; last?: number } = {},
): DecisionRecord[] {
  const limit = options.last ?? DEFAULT_LAST;
  const rowNeedle = options.row?.trim().toLowerCase() ?? "";
  const filtered = rowNeedle === ""
    ? [...records]
    : records.filter((r) => r.row.toLowerCase().includes(rowNeedle));

  const tokens = queryTokens(options.query ?? "");
  if (tokens.length === 0) {
    return filtered.reverse().slice(0, limit);
  }

  return filtered
    .map((record, index) => ({ record, index, score: scoreMatch(record, tokens) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || b.index - a.index)
    .slice(0, limit)
    .map((entry) => entry.record);
}

/** Formats matched decisions as a compact human- and agent-readable precedent list. */
export function formatDecisions(
  records: readonly DecisionRecord[],
  options: { total: number; query?: string; row?: string },
): string {
  if (options.total === 0) return "no decisions recorded yet";
  if (records.length === 0) return `no matching decisions (0 of ${options.total} total)`;

  const filters: string[] = [];
  if (options.row) filters.push(`row=${JSON.stringify(options.row)}`);
  if (options.query) filters.push(`query=${JSON.stringify(options.query)}`);
  const suffix = filters.length > 0 ? `, ${filters.join(", ")}` : "";
  const lines = [`decisions (showing ${records.length} of ${options.total}${suffix}):`];

  for (const r of records) {
    const when = r.at.length >= 16 ? `${r.at.slice(0, 16)}Z` : r.at;
    const rowTag = r.row ? `  [${r.row}]` : "";
    const answerText = compact(
      typeof r.answer === "string" ? r.answer : JSON.stringify(r.answer),
      180,
    );
    lines.push(`  ${when}${rowTag}  ${r.id}  ${r.kind}=${answerText}`);
    if (r.prompt !== "") lines.push(`    asked: ${r.prompt}`);
    if (r.why !== null) lines.push(`    why: ${r.why}`);
  }
  return lines.join("\n");
}
