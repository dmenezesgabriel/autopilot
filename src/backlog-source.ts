import { join } from "node:path";
import type { Backlog } from "./workflow.ts";

/** How long an id may be, and what it may hold, when a command prints it: one line of printable text. */
export const MAX_ROW_ID_CHARS = 200;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** What reading the next row touches outside this module, so a test can stand in for it with a named fake. */
export interface BacklogPorts {
  /** The text of a file, or null when it does not exist; any other failure is thrown. */
  readText(path: string): Promise<string | null>;
  /** The first line a command printed, or null when it printed nothing; a failing command throws. */
  firstLine(command: string | string[], cwd: string, timeoutMs: number): Promise<string | null>;
}

/** One open backlog item summarized for `autopilot ps`. */
export type BacklogRow = { id: string; title: string };

/** Leading state words treated as runnable/open when scanning backlog tables after the next marker. */
export const OPEN_BACKLOG_STATES = new Set(["open", "partial", "queued", "pending", "todo", "blocked"]);

const STATE_HEADER = /^(state|status)$/i;
const SEPARATOR_ROW = /^\|[\s:|-]+\|$/;
const LEADING_STATE_BREAK = /[\s(\u2014\u2190:,;]/;

/** Splits a markdown table row on unescaped `|` boundaries, trimming each cell. */
export function splitMarkdownRow(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (ch === "\\" && line[i + 1] === "|") {
      current += "\\|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  if (cells[0] === "") cells.shift();
  if (cells.at(-1) === "") cells.pop();
  return cells;
}

/** Strips markdown links, backticks, emphasis markers, and escaped pipes from a table cell for single-line display. */
export function cleanBacklogText(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replaceAll("\\|", "|")
    .replaceAll("**", "")
    .replaceAll("__", "")
    .replaceAll("`", "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The id in the first column of the backlog row carrying `marker`, or null when no row does. A table row
 * is the only line that counts: the backlog's prose also names the marker. The marker follows the row's
 * state, whichever that is (`open ← next`, `partial ← next`), because an item part-way through is still the
 * one to continue. Where several rows carry it, the first is the next.
 *
 * @example
 * nextBacklogRow("| `ID-1` | A title | open ← next |", "← next"); // => "ID-1"
 */
export function nextBacklogRow(backlog: string, marker: string): string | null {
  const line = backlog.split("\n").find((candidate) => candidate.startsWith("|") && candidate.includes(marker));
  if (!line) return null;
  const firstColumn = splitMarkdownRow(line)[0]?.replaceAll("`", "");
  return firstColumn || line.trim();
}

/**
 * Returns up to `limit` open backlog rows starting at the row carrying `marker` (inclusive), continuing across
 * later tables in the same file that share the marker table's first header column and have a `State`/`Status`
 * column. Unrelated tables (such as milestones or debt lists) and non-open rows are skipped.
 */
export function nextBacklogRows(backlog: string, marker: string, limit = 3): BacklogRow[] {
  if (limit <= 0) return [];
  const lines = backlog.split("\n");
  const markerIndex = lines.findIndex((line) => line.startsWith("|") && line.includes(marker));
  if (markerIndex === -1) return [];

  const headerIndex = tableHeaderIndex(lines, markerIndex);
  const header = splitMarkdownRow(lines[headerIndex] ?? "");
  const stateCol = stateColumnIndex(header);
  const rows: BacklogRow[] = [rowFromLine(lines[markerIndex] ?? "", marker)];
  if (header.length < 2 || stateCol === -1 || rows.length >= limit) return rows;

  const idHeader = (header[0] ?? "").toLowerCase();
  collectOpenRowsAfter(lines, markerIndex + 1, idHeader, stateCol, header, limit, rows);
  return rows;
}

function tableHeaderIndex(lines: readonly string[], rowIndex: number): number {
  let index = rowIndex;
  while (index > 0 && (lines[index - 1] ?? "").startsWith("|")) index -= 1;
  return index;
}

function stateColumnIndex(header: readonly string[]): number {
  return header.findIndex((cell) => STATE_HEADER.test(cell.trim()));
}

function rowFromLine(line: string, fallback = ""): BacklogRow {
  const cells = splitMarkdownRow(line);
  const id = cleanBacklogText(cells[0] ?? fallback);
  const title = cleanBacklogText(cells[1] ?? "");
  return { id, title };
}

function isOpenStateCell(cell: string): boolean {
  const normalized = cleanBacklogText(cell).toLowerCase();
  const token = normalized.split(LEADING_STATE_BREAK)[0] ?? "";
  return OPEN_BACKLOG_STATES.has(token);
}

function collectOpenRowsAfter(
  lines: readonly string[],
  startIndex: number,
  idHeader: string,
  initialStateCol: number,
  initialHeader: readonly string[],
  limit: number,
  out: BacklogRow[],
): void {
  let active = initialHeader.length >= 2 && initialStateCol !== -1;
  let stateCol = initialStateCol;

  for (let i = startIndex; i < lines.length && out.length < limit; i++) {
    const line = lines[i] ?? "";
    if (!line.startsWith("|")) {
      active = false;
      continue;
    }
    const previous = lines[i - 1] ?? "";
    if (!previous.startsWith("|")) {
      const header = splitMarkdownRow(line);
      stateCol = stateColumnIndex(header);
      active = header.length >= 2 && (header[0] ?? "").toLowerCase() === idHeader && stateCol !== -1;
      continue;
    }
    if (!active || SEPARATOR_ROW.test(line.trim())) continue;
    const cells = splitMarkdownRow(line);
    if (stateCol >= cells.length || !isOpenStateCell(cells[stateCol] ?? "")) continue;
    out.push(rowFromLine(line));
  }
}

/**
 * The id a command printed, checked. The loop writes it into the journal and uses it to say which row a
 * session worked on, so what a command prints is not trusted: it must be a single line of printable
 * characters of bounded length. A refusal names the offending value and the shape expected.
 *
 * @example
 * checkedRowId("  TASK-7 "); // => "TASK-7"
 */
export function checkedRowId(line: string): string {
  const id = line.trim();
  if (id.length <= MAX_ROW_ID_CHARS && !CONTROL_CHARACTERS.test(id)) return id;
  const shown = JSON.stringify(id.length > 60 ? `${id.slice(0, 60)}…` : id);
  throw new Error(`backlog command printed an invalid row id ${shown}: expected one line of at most ${MAX_ROW_ID_CHARS} printable characters`);
}

/**
 * The id of the next row from the workflow's backlog source, or null when none is left. It is read once
 * per iteration and the answer is used as it is; a source that cannot be read is an error, never an empty
 * answer, because reading a broken source as "no work left" would end the loop quietly.
 */
export async function readNextRow(backlog: Backlog, repoRoot: string, ports: BacklogPorts): Promise<string | null> {
  if (backlog.source === "command") {
    const line = await ports.firstLine(backlog.command, repoRoot, backlog.timeoutMs);
    return line === null ? null : checkedRowId(line);
  }
  const path = join(repoRoot, backlog.file);
  const text = await ports.readText(path);
  if (text === null) {
    throw new Error(`backlog file ${path} not found; set backlog.file, or use backlog.source: command to name the next row by a command`);
  }
  return nextBacklogRow(text, backlog.marker);
}
