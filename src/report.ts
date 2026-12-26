import type { CommitRange } from "./commit-graph.ts";
import type { LoopEvent } from "./event-registry.ts";
import {
  iterationsOf,
  limitSwitchesOf,
  limitWaitsOf,
  restartsOf,
  type IterationRecord,
  type LimitWait,
  type Restart,
} from "./report-iterations.ts";
import { timeLines, timeSplitOf, type TimeSplit } from "./report-time.ts";
import { usageLines, usageOf, type UsageSummary } from "./report-usage.ts";
import type { TranscriptStats } from "./transcript-stats.ts";

export type ReportInput = {
  events: LoopEvent[];
  headNow: string;
  /** One count per range, in order; null when git no longer has the range's commits. */
  countCommits(ranges: CommitRange[]): Promise<Array<number | null>>;
  transcripts: Map<string, TranscriptStats>;
};

export type ReportRow = IterationRecord & {
  /** Null when git no longer has the heads the journal recorded. */
  commits: number | null;
  costUsd: number | null;
  llmCalls: number;
  compactions: number;
};

export type Report = {
  rows: ReportRow[];
  restarts: Restart[];
  limitWaits: LimitWait[];
  limitSwitches: number;
  time: TimeSplit | null;
  usage: UsageSummary;
};

/**
 * Joins the journal to git and to the transcripts by exact keys: an iteration's session id names its
 * transcript, and the heads the journal recorded bound its commits. Nothing here is a time window.
 */
export async function buildReport(input: ReportInput): Promise<Report> {
  const records = iterationsOf(input.events, input.headNow);
  // An iteration with no recorded end shipped nothing: its range is empty.
  const counts = await input.countCommits(records.map((record) => ({ from: record.headStart, to: record.headEnd ?? record.headStart })));
  const rows = records.map((record, index) => joinRow(record, counts[index] ?? null, input.transcripts));
  return {
    rows,
    restarts: restartsOf(input.events),
    limitWaits: limitWaitsOf(input.events),
    limitSwitches: limitSwitchesOf(input.events),
    time: timeSplitOf(input.events),
    usage: usageOf(rows, input.transcripts),
  };
}

function joinRow(record: IterationRecord, commits: number | null, transcripts: ReportInput["transcripts"]): ReportRow {
  const stats = record.sessionId === null ? undefined : transcripts.get(record.sessionId);
  return {
    ...record,
    agent: record.agent ?? stats?.agent ?? null,
    commits,
    costUsd: stats?.costUsd ?? null,
    llmCalls: stats?.llmCalls ?? 0,
    compactions: stats?.compactions ?? 0,
  };
}

type Group = { agent: string; outcome: string; rows: ReportRow[] };

function groupsOf(rows: ReportRow[]): Group[] {
  const groups = new Map<string, Group>();
  for (const row of rows) {
    const agent = row.agent ?? "unknown";
    const key = `${agent}/${row.outcome}`;
    const group = groups.get(key) ?? { agent, outcome: row.outcome, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => `${a.agent}${a.outcome}`.localeCompare(`${b.agent}${b.outcome}`));
}

const hours = (ms: number): number => ms / 3_600_000;
const sum = (rows: ReportRow[], pick: (row: ReportRow) => number): number =>
  rows.reduce((total, row) => total + pick(row), 0);
const perCommit = (value: number, commits: number): string =>
  commits === 0 ? "-" : (value / commits).toFixed(commits >= 10 ? 0 : 1);

function groupLine(group: Group): string {
  const commits = sum(group.rows, (row) => row.commits ?? 0);
  const wallMin = sum(group.rows, (row) => row.endMs - row.startMs) / 60_000;
  const cost = sum(group.rows, (row) => row.costUsd ?? 0);
  const calls = sum(group.rows, (row) => row.llmCalls);
  const cols = [
    group.agent.padEnd(8),
    group.outcome.padEnd(12),
    String(group.rows.length).padStart(5),
    String(commits).padStart(8),
    hours(wallMin * 60_000).toFixed(1).padStart(7),
    perCommit(wallMin, commits).padStart(11),
    (cost > 0 ? cost.toFixed(2) : "-").padStart(8),
    (calls > 0 ? perCommit(calls, commits) : "-").padStart(12),
    String(sum(group.rows, (row) => row.compactions)).padStart(12),
  ];
  return cols.join(" ");
}

const HEADER = "agent    outcome      iters  commits   hours  min/commit    cost $  calls/commit  compactions";

function uncountedLines(rows: ReportRow[]): string[] {
  const uncounted = rows.filter((row) => row.commits === null).length;
  return uncounted === 0 ? [] : [`iterations whose commits git no longer has, left out of the counts: ${uncounted}`];
}

/** Ways a run ends that its operator chose or the service manager caused; a halt or a death is not one. */
const CHOSEN_ENDS: ReadonlySet<Restart["after"]> = new Set(["stopped", "signalled", "exhausted"]);

function restartLines(restarts: Restart[]): string[] {
  const unplanned = restarts.filter((restart) => !CHOSEN_ENDS.has(restart.after));
  const lines = [`restarts after a run that did not end by a stop, a signal or an empty backlog: ${unplanned.length} of ${restarts.length}`];
  for (const restart of unplanned) {
    const when = new Date(restart.atMs).toISOString().slice(0, 16);
    lines.push(`  ${when}Z  after ${restart.after.padEnd(8)} silent ${hours(restart.silentMs).toFixed(1)} h before it`);
  }
  return lines;
}

function limitLines(waits: LimitWait[], switches: number): string[] {
  const planned = waits.reduce((total, wait) => total + wait.plannedMs, 0);
  const actual = waits.reduce((total, wait) => total + wait.actualMs, 0);
  const early = waits.filter((wait) => wait.early).length;
  const lines = [
    `limit waits: ${waits.length}, planned ${(planned / 60_000).toFixed(0)} min, slept ${(actual / 60_000).toFixed(0)} min, ended early by the probe ${early}`,
  ];
  if (switches > 0) lines.push(`switched past a limit: ${switches}`);
  return lines;
}

/** The report as text: one line per agent and outcome, the unplanned restarts, the limit waits, where the time went, and per-model usage when recorded. */
export function formatReport(report: Report): string {
  const usage = usageLines(report.usage);
  const lines = [
    HEADER,
    ...groupsOf(report.rows).map(groupLine),
    ...uncountedLines(report.rows),
    "",
    ...restartLines(report.restarts),
    "",
    ...limitLines(report.limitWaits, report.limitSwitches),
    "",
    ...timeLines(report.time),
    ...(usage.length > 0 ? ["", ...usage] : []),
  ];
  return lines.join("\n");
}
