import { readdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import { openTranscriptStream } from "./transcript-stats.ts";

/** One tool call observed in a turn of an `acp-*.jsonl` transcript. */
export type TailTool = {
  id: string;
  title: string;
  target: string;
  status: string;
};

/** One prompt turn reconstructed from an `acp-*.jsonl` transcript. */
export type TailTurn = {
  atMs: number;
  prompt: string;
  tools: TailTool[];
  message: string;
  stopReason: string | null;
  error: string | null;
};

/** Parsed turns from one transcript file. */
export type TranscriptTail = {
  file: string;
  totalTurns: number;
  turns: TailTurn[];
};

export type TailFormatOptions = {
  maxTurns: number;
  maxTools: number;
  maxChars: number;
};

export const DEFAULT_TAIL_OPTIONS: TailFormatOptions = {
  maxTurns: 2,
  maxTools: 15,
  maxChars: 2000,
};

const TRANSCRIPT_NAME = /^acp-.*\.jsonl(\.gz)?$/;

/** The newest `acp-*.jsonl(.gz)` filename in `runDir` (preferring raw over `.gz` for the same stamp), or null. */
export async function latestTranscriptIn(runDir: string): Promise<string | null> {
  const entries = await readdir(runDir).catch(() => null);
  if (entries === null) return null;
  const names = new Set(entries.filter((name) => TRANSCRIPT_NAME.test(name)));
  const unique = [...names]
    .filter((name) => !name.endsWith(".gz") || !names.has(name.slice(0, -3)))
    .sort();
  return unique.at(-1) ?? null;
}

type MutableTurn = TailTurn & {
  toolById: Map<string, TailTool>;
  brokeSinceText: boolean;
};

/** Streams an `acp-*.jsonl` or `.jsonl.gz` file into structured turns (assistant text + tool calls, no thinking frames). */
export async function readTranscriptTail(path: string, file: string): Promise<TranscriptTail> {
  const turns: MutableTurn[] = [];
  let current: MutableTurn | null = null;
  for await (const line of createInterface({ input: openTranscriptStream(path) })) {
    const parsed = parseOuter(line);
    if (parsed === null) continue;
    const { atMs, message } = parsed;
    if (message["method"] === "session/prompt") {
      current = {
        atMs,
        prompt: promptTextOf(message),
        tools: [],
        toolById: new Map(),
        message: "",
        stopReason: null,
        error: null,
        brokeSinceText: false,
      };
      turns.push(current);
      continue;
    }
    if (current === null) continue;
    foldTurnMessage(current, message);
  }
  return {
    file,
    totalTurns: turns.length,
    turns: turns.map(({ atMs, prompt, tools, message, stopReason, error }) => ({
      atMs,
      prompt,
      tools,
      message,
      stopReason,
      error,
    })),
  };
}

/** Renders the trailing turns of a transcript concisely for an orchestrator or operator. */
export function formatTranscriptTail(
  tail: TranscriptTail,
  options: TailFormatOptions = DEFAULT_TAIL_OPTIONS,
): string {
  if (tail.turns.length === 0) return `${tail.file}: no turns recorded yet`;
  const shown = tail.turns.slice(-Math.max(1, options.maxTurns));
  const firstNumber = tail.totalTurns - shown.length + 1;
  const body = shown.map((turn, offset) => formatTurn(turn, firstNumber + offset, options)).join("\n\n");
  return `${tail.file} (${tail.totalTurns} ${tail.totalTurns === 1 ? "turn" : "turns"})\n${body}`;
}

function formatTurn(turn: TailTurn, n: number, options: TailFormatOptions): string {
  const status = turn.stopReason ?? (turn.error !== null ? `error: ${turn.error}` : "in progress");
  const lines = [
    `--- turn #${n} (${new Date(turn.atMs).toISOString()}) ${status} ---`,
    `prompt: ${compact(turn.prompt, 140)}`,
  ];
  if (turn.tools.length > 0 && options.maxTools > 0) {
    const recentTools = turn.tools.slice(-options.maxTools);
    const skipped = turn.tools.length - recentTools.length;
    lines.push("tools:");
    if (skipped > 0) lines.push(`  ... (${skipped} earlier tool ${skipped === 1 ? "call" : "calls"})`);
    for (const tool of recentTools) {
      lines.push(`  [${tool.status}] ${tool.title}${tool.target ? `: ${tool.target}` : ""}`);
    }
  }
  const text = turn.message.trim();
  if (text === "") {
    lines.push("assistant: (no text yet)");
  } else if (text.length > options.maxChars) {
    lines.push(`assistant:\n... (truncated ${text.length - options.maxChars} chars)\n${text.slice(-options.maxChars)}`);
  } else {
    lines.push(`assistant:\n${text}`);
  }
  return lines.join("\n");
}

function foldTurnMessage(turn: MutableTurn, message: Record<string, unknown>): void {
  if (message["method"] === "session/update") {
    const update = (message["params"] as { update?: Record<string, unknown> } | undefined)?.update;
    if (update !== undefined) foldUpdate(turn, update);
    return;
  }
  const result = message["result"] as { stopReason?: unknown } | undefined;
  if (typeof result?.stopReason === "string") {
    turn.stopReason = result.stopReason;
    return;
  }
  const error = message["error"] as { message?: unknown } | undefined;
  if (typeof error?.message === "string") turn.error = error.message;
}

function foldUpdate(turn: MutableTurn, update: Record<string, unknown>): void {
  const kind = update["sessionUpdate"];
  if (kind === "agent_message_chunk") {
    const text = (update["content"] as { text?: unknown } | undefined)?.text;
    if (typeof text !== "string" || text === "") return;
    if (turn.brokeSinceText && turn.message !== "" && !turn.message.endsWith("\n") && !text.startsWith("\n")) {
      turn.message += "\n";
    }
    turn.message += text;
    turn.brokeSinceText = false;
    return;
  }
  if (kind === "tool_call") {
    turn.brokeSinceText = true;
    const id = typeof update["toolCallId"] === "string" ? update["toolCallId"] : `tool-${turn.tools.length + 1}`;
    const title = firstText(update["title"], update["name"], update["kind"]) ?? "tool";
    const status = typeof update["status"] === "string" ? update["status"] : "in_progress";
    const tool: TailTool = { id, title, target: targetOf(update["rawInput"]), status };
    turn.tools.push(tool);
    turn.toolById.set(id, tool);
    return;
  }
  if (kind === "tool_call_update" && typeof update["toolCallId"] === "string") {
    const existing = turn.toolById.get(update["toolCallId"]);
    if (existing === undefined) return;
    if (typeof update["status"] === "string") existing.status = update["status"];
    if (existing.target === "") existing.target = targetOf(update["rawInput"]);
  }
}

function parseOuter(line: string): { atMs: number; message: Record<string, unknown> } | null {
  try {
    const outer = JSON.parse(line) as { at?: unknown; line?: unknown };
    if (typeof outer.at !== "number" || typeof outer.line !== "string") return null;
    const message = JSON.parse(outer.line) as unknown;
    return typeof message === "object" && message !== null
      ? { atMs: outer.at, message: message as Record<string, unknown> }
      : null;
  } catch {
    return null;
  }
}

function promptTextOf(message: Record<string, unknown>): string {
  const blocks = (message["params"] as { prompt?: unknown } | undefined)?.prompt;
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((block) => (typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text"
      ? String((block as { text?: unknown }).text ?? "")
      : ""))
    .filter((text) => text !== "")
    .join("\n");
}

function targetOf(rawInput: unknown): string {
  if (typeof rawInput !== "object" || rawInput === null) return "";
  const input = rawInput as Record<string, unknown>;
  const raw = firstText(input["command"], input["cmd"], input["path"], input["file_path"], input["pattern"]);
  return raw === null ? "" : compact(raw, 90);
}

function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return null;
}

function compact(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
}
