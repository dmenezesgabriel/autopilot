import { ITERATION_OUTCOME, type IterationOutcome } from "./event-registry.ts";
import type { JournalEvent } from "./journal-summary.ts";
import type { Outcome } from "./report-iterations.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_WINDOW_MS = 48 * HOUR_MS;
const PRIOR_SPAN_MS = 7 * DAY_MS;

const DURATION_UNITS: Record<string, number> = {
  m: MINUTE_MS,
  h: HOUR_MS,
  d: DAY_MS,
  w: 7 * DAY_MS,
};

/**
 * Parses a `--since` window: either a relative shorthand (`30m`, `24h`, `48h`, `7d`, `2w`)
 * subtracted from `nowMs`, or an ISO date/timestamp.
 */
export function parseSince(spec: string, nowMs: number = Date.now()): number {
  const trimmed = spec.trim();
  const rel = /^(\d+)([mhdw])$/i.exec(trimmed);
  if (rel !== null) {
    const amount = Number(rel[1]);
    const unit = DURATION_UNITS[(rel[2] ?? "").toLowerCase()];
    if (amount > 0 && unit !== undefined) return nowMs - amount * unit;
  }
  const parsed = Date.parse(trimmed);
  if (trimmed.length >= 4 && !Number.isNaN(parsed) && /[-T:]/.test(trimmed)) return parsed;
  throw new Error(`--since: expected a duration like 24h, 48h, 7d or an ISO timestamp, got ${JSON.stringify(spec)}`);
}

/** One iteration reconstructed from `events.jsonl`, with its model, outcome, asks, compactions, and async check results. */
export type IterationMetrics = {
  n: number;
  row: string;
  agent: string | null;
  model: string | null;
  outcome: Outcome;
  startMs: number;
  endMs: number;
  headEnd: string | null;
  answers: number;
  replies: number;
  defaults: number;
  hung: number;
  compactions: number;
  ordersClosed: number;
  checkFailed: number;
};

/** Outcome and throughput scores over a set of finished iterations. */
export type WindowScore = {
  iters: number;
  done: number;
  donePct: number;
  cleanPct: number;
  revFailPct: number;
  asksPerIter: number;
  medMin: number;
};

/** Per-model scorecard over finished iterations. */
export type ModelScore = WindowScore & {
  model: string;
  avgCompactions: number;
};

/** Cumulative per-row effort, intervention, and failure breakdown. */
export type RowScore = {
  row: string;
  iters: number;
  done: number;
  hours: number;
  asks: number;
  replies: number;
  revFail: number;
  ordersClosed: number;
};

/** Windowed journal analytics: rolling health, model scorecards, row load, and drift alerts. */
export type JournalAnalytics = {
  sinceMs: number | null;
  windowHours: number;
  totalIterations: number;
  recent: WindowScore;
  prior: WindowScore;
  byModel: ModelScore[];
  byRow: RowScore[];
  activeRow: RowScore | null;
  alerts: string[];
};

const atMsOf = (event: JournalEvent): number => {
  const ms = Date.parse(String(event.at ?? ""));
  return Number.isNaN(ms) ? 0 : ms;
};

function isCompletedCompaction(event: JournalEvent): boolean {
  if (event.type !== "agent_signal") return false;
  const method = event["method"];
  const params = event["params"] as { status?: unknown } | undefined;
  return typeof method === "string" && method.includes("compaction") && params?.status === "completed";
}

function attachCheckFailure(finished: IterationMetrics[], event: JournalEvent): void {
  const findings = typeof event["findings"] === "string" ? event["findings"] : "";
  if (findings.length > 0) {
    for (let i = finished.length - 1; i >= 0; i -= 1) {
      const it = finished[i]!;
      if (it.outcome === "done" && it.headEnd !== null && it.headEnd.length >= 7 && findings.includes(it.headEnd.slice(0, 7))) {
        it.checkFailed += 1;
        return;
      }
    }
  }
  for (let i = finished.length - 1; i >= 0; i -= 1) {
    const it = finished[i]!;
    if (it.outcome === "done") {
      it.checkFailed += 1;
      return;
    }
  }
}

/** Walks `events.jsonl` once to reconstruct every iteration's metrics and attach post-iteration events. */
export function extractIterations(events: readonly JournalEvent[]): IterationMetrics[] {
  const finished: IterationMetrics[] = [];
  let cur: IterationMetrics | null = null;
  let lastOwnMs = 0;

  for (const event of events) {
    const ms = atMsOf(event);
    if (event.type === "iteration_started") {
      if (cur !== null) {
        cur.endMs = lastOwnMs || ms;
        cur.outcome = "interrupted";
        finished.push(cur);
      }
      cur = {
        n: finished.length + 1,
        row: String(event["row"] ?? ""),
        agent: null,
        model: null,
        outcome: "open",
        startMs: ms,
        endMs: ms,
        headEnd: null,
        answers: 0,
        replies: 0,
        defaults: 0,
        hung: 0,
        compactions: 0,
        ordersClosed: 0,
        checkFailed: 0,
      };
      lastOwnMs = ms;
      continue;
    }

    if (event.type === "order_closed") {
      const target = cur ?? finished.at(-1);
      if (target !== undefined) target.ordersClosed += 1;
      continue;
    }

    if (event.type === "workflow_check_failed") {
      attachCheckFailure(finished, event);
      continue;
    }

    if (cur === null) continue;

    if (event.type === "loop_started") {
      // Old loop died before this restart; freeze lastOwnMs so downtime isn't billed to the crashed iteration.
      cur.endMs = lastOwnMs;
      continue;
    }

    if (event.type in ITERATION_OUTCOME) {
      const outcome = ITERATION_OUTCOME[event.type] as IterationOutcome;
      cur.outcome = outcome;
      cur.endMs = outcome === "interrupted" ? lastOwnMs : ms;
      cur.headEnd = typeof event["head"] === "string" ? event["head"] : null;
      finished.push(cur);
      cur = null;
      continue;
    }

    lastOwnMs = ms;
    cur.endMs = ms;
    if (event.type === "session_started") {
      if (typeof event["agent"] === "string") cur.agent = event["agent"];
      if (typeof event["model"] === "string") cur.model = event["model"];
    } else if (event.type === "model_switched") {
      const to = event["to"] as Record<string, unknown> | undefined;
      if (typeof to?.["agent"] === "string") cur.agent = to["agent"];
      if (typeof to?.["model"] === "string") cur.model = to["model"];
    } else if (event.type === "needs_answer") {
      cur.answers += 1;
    } else if (event.type === "needs_reply") {
      cur.replies += 1;
    } else if (event.type === "answer_defaulted" || event.type === "reply_defaulted") {
      cur.defaults += 1;
    } else if (event.type === "possibly_hung") {
      cur.hung += 1;
    } else if (isCompletedCompaction(event)) {
      cur.compactions += 1;
    }
  }

  return cur === null ? finished : [...finished, cur];
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function scoreWindow(items: readonly IterationMetrics[]): WindowScore {
  const iters = items.length;
  const done = items.filter((it) => it.outcome === "done");
  const clean = done.filter((it) => it.replies === 0 && it.checkFailed === 0 && it.hung === 0);
  const revFail = done.filter((it) => it.checkFailed > 0);
  const durs = done
    .map((it) => Math.max(0, (it.endMs - it.startMs) / MINUTE_MS))
    .sort((a, b) => a - b);
  const totalAsks = items.reduce((sum, it) => sum + it.answers + it.replies, 0);
  return {
    iters,
    done: done.length,
    donePct: iters > 0 ? Math.round((100 * done.length) / iters) : 0,
    cleanPct: done.length > 0 ? Math.round((100 * clean.length) / done.length) : 0,
    revFailPct: done.length > 0 ? Math.round((100 * revFail.length) / done.length) : 0,
    asksPerIter: iters > 0 ? round2(totalAsks / iters) : 0,
    medMin: durs.length > 0 ? Math.round(durs[Math.floor(durs.length / 2)] ?? 0) : 0,
  };
}

function modelScoresOf(items: readonly IterationMetrics[]): ModelScore[] {
  const groups = new Map<string, IterationMetrics[]>();
  for (const it of items) {
    const key = it.agent === null ? "unknown" : `${it.agent}/${it.model ?? "default"}`;
    const list = groups.get(key) ?? [];
    list.push(it);
    groups.set(key, list);
  }
  return [...groups.entries()]
    .map(([model, xs]) => {
      const done = xs.filter((it) => it.outcome === "done");
      const avgCompactions = done.length > 0
        ? round1(done.reduce((sum, it) => sum + it.compactions, 0) / done.length)
        : 0;
      return { model, ...scoreWindow(xs), avgCompactions };
    })
    .sort((a, b) => b.iters - a.iters || a.model.localeCompare(b.model));
}

function rowScoresOf(items: readonly IterationMetrics[], nowMs: number): RowScore[] {
  const rows = new Map<string, RowScore>();
  for (const it of items) {
    const rowName = it.row || "(unknown)";
    const acc = rows.get(rowName) ?? {
      row: rowName,
      iters: 0,
      done: 0,
      hours: 0,
      asks: 0,
      replies: 0,
      revFail: 0,
      ordersClosed: 0,
    };
    const end = it.outcome === "open" ? Math.max(it.endMs, nowMs) : it.endMs;
    acc.iters += 1;
    if (it.outcome === "done") acc.done += 1;
    acc.hours += Math.max(0, end - it.startMs) / HOUR_MS;
    acc.asks += it.answers;
    acc.replies += it.replies;
    acc.revFail += it.checkFailed;
    acc.ordersClosed += it.ordersClosed;
    rows.set(rowName, acc);
  }
  return [...rows.values()]
    .map((r) => ({ ...r, hours: round1(r.hours) }))
    .sort((a, b) => b.hours - a.hours || b.iters - a.iters || a.row.localeCompare(b.row));
}

function buildAlerts(
  recent: WindowScore,
  prior: WindowScore,
  windowHours: number,
  activeRow: RowScore | null,
  last7dModels: readonly ModelScore[],
): string[] {
  const alerts: string[] = [];
  if (recent.done >= 5 && prior.done >= 3 && recent.revFailPct - prior.revFailPct >= 15) {
    alerts.push(`review-fail regression: ${prior.revFailPct}% -> ${recent.revFailPct}% (last ${windowHours}h vs prior)`);
  }
  if (recent.done >= 5 && prior.done >= 3 && prior.cleanPct - recent.cleanPct >= 15) {
    alerts.push(`clean-pass drop: ${prior.cleanPct}% -> ${recent.cleanPct}% (last ${windowHours}h vs prior)`);
  }
  if (recent.iters >= 5 && prior.iters >= 3 && prior.asksPerIter > 0 && recent.asksPerIter >= prior.asksPerIter * 2 && recent.asksPerIter >= 0.8) {
    alerts.push(`orchestrator ask-churn spike: ${prior.asksPerIter} -> ${recent.asksPerIter} asks/iter (last ${windowHours}h)`);
  }
  if (activeRow !== null && activeRow.iters >= 10) {
    alerts.push(
      `active row ${activeRow.row} heavy load: ${activeRow.iters} iters (${activeRow.hours.toFixed(1)}h), ${activeRow.asks} asks, ${activeRow.ordersClosed} orders closed`,
    );
  }
  for (const model of last7dModels) {
    if (model.done >= 5 && model.avgCompactions >= 10) {
      alerts.push(`high compaction on ${model.model}: ${model.avgCompactions.toFixed(1)} compactions/iter`);
    }
  }
  return alerts;
}

/**
 * Computes windowed outcome scores, model scorecards, per-row load, and drift alerts from `events.jsonl` alone.
 *
 * @example
 * analyzeJournal(events, { sinceMs: parseSince("7d") }).alerts;
 */
export function analyzeJournal(
  events: readonly JournalEvent[],
  options: { sinceMs?: number; windowMs?: number; nowMs?: number } = {},
): JournalAnalytics {
  const all = extractIterations(events);
  const lastEventMs = events.length > 0 ? atMsOf(events[events.length - 1]!) : Date.now();
  const nowMs = options.nowMs ?? lastEventMs;
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const windowHours = Math.round(windowMs / HOUR_MS);
  const sinceMs = options.sinceMs ?? null;

  const finishedAll = all.filter((it) => it.outcome !== "open");
  const openIter = all.find((it) => it.outcome === "open") ?? null;

  const recentCut = nowMs - windowMs;
  const priorCut = Math.min(nowMs - PRIOR_SPAN_MS, nowMs - 2 * windowMs);
  const recent = scoreWindow(finishedAll.filter((it) => it.startMs >= recentCut));
  const prior = scoreWindow(finishedAll.filter((it) => it.startMs >= priorCut && it.startMs < recentCut));

  const scopedAll = sinceMs === null ? all : all.filter((it) => it.startMs >= sinceMs);
  const scopedFinished = scopedAll.filter((it) => it.outcome !== "open");

  const allRowScores = rowScoresOf(all, nowMs);
  const activeRow = openIter === null ? null : (allRowScores.find((r) => r.row === (openIter.row || "(unknown)")) ?? null);
  const last7dModels = modelScoresOf(finishedAll.filter((it) => it.startMs >= nowMs - PRIOR_SPAN_MS));

  return {
    sinceMs,
    windowHours,
    totalIterations: scopedAll.length,
    recent,
    prior,
    byModel: modelScoresOf(scopedFinished),
    byRow: rowScoresOf(scopedAll, nowMs),
    activeRow,
    alerts: buildAlerts(recent, prior, windowHours, activeRow, last7dModels),
  };
}

/** Formats triggered drift/anomaly alerts as plain lines, or empty when none fired. */
export function formatAlerts(alerts: readonly string[]): string[] {
  if (alerts.length === 0) return [];
  return ["alerts:", ...alerts.map((alert) => `  - ${alert}`)];
}

function formatWindowSummary(analytics: JournalAnalytics): string[] {
  const { recent, prior, windowHours } = analytics;
  const line = (label: string, s: WindowScore): string =>
    `  ${label.padEnd(14)} ${String(s.iters).padStart(3)} iters  ${String(s.done).padStart(3)} done (${String(s.donePct).padStart(3)}%)  clean ${String(s.cleanPct).padStart(3)}%  rev-fail ${String(s.revFailPct).padStart(3)}%  asks/iter ${s.asksPerIter.toFixed(2).padStart(4)}  med ${String(s.medMin).padStart(3)}m`;
  return [
    "rolling health:",
    line(`last ${windowHours}h`, recent),
    ...(prior.iters > 0 ? [line("prior window", prior)] : []),
  ];
}

/** Plain-text per-model scorecard for `autopilot report --by model`. */
export function formatModelReport(analytics: JournalAnalytics): string {
  const width = Math.min(48, Math.max(20, ...analytics.byModel.map((m) => m.model.length)));
  const header = `${"model".padEnd(width)}  iters  done  done%  clean%  rev-fail%  asks/iter  med_m  comp/iter`;
  const rows = analytics.byModel.map((m) =>
    [
      m.model.slice(0, width).padEnd(width),
      String(m.iters).padStart(6),
      String(m.done).padStart(5),
      `${m.donePct}%`.padStart(6),
      `${m.cleanPct}%`.padStart(7),
      `${m.revFailPct}%`.padStart(10),
      m.asksPerIter.toFixed(2).padStart(10),
      `${m.medMin}m`.padStart(6),
      m.avgCompactions.toFixed(1).padStart(10),
    ].join(" "),
  );
  const scope = analytics.sinceMs === null ? "all time" : `since ${new Date(analytics.sinceMs).toISOString().slice(0, 16)}Z`;
  const lines = [
    `model scorecard (${scope}, ${analytics.byModel.reduce((s, m) => s + m.iters, 0)} finished iterations):`,
    header,
    ...(rows.length > 0 ? rows : ["  (no finished iterations in this window)"]),
    "",
    ...formatWindowSummary(analytics),
  ];
  const alertLines = formatAlerts(analytics.alerts);
  if (alertLines.length > 0) lines.push("", ...alertLines);
  return lines.join("\n");
}

/** Plain-text per-row effort & thrash scorecard for `autopilot report --by row`. */
export function formatRowReport(analytics: JournalAnalytics): string {
  const width = Math.min(44, Math.max(12, ...analytics.byRow.map((r) => r.row.length)));
  const header = `${"row".padEnd(width)}  iters  done   hours  asks  replies  rev-fail  orders`;
  const rows = analytics.byRow.map((r) =>
    [
      r.row.slice(0, width).padEnd(width),
      String(r.iters).padStart(6),
      String(r.done).padStart(5),
      r.hours.toFixed(1).padStart(7),
      String(r.asks).padStart(5),
      String(r.replies).padStart(8),
      String(r.revFail).padStart(9),
      String(r.ordersClosed).padStart(7),
    ].join(" "),
  );
  const scope = analytics.sinceMs === null ? "all time" : `since ${new Date(analytics.sinceMs).toISOString().slice(0, 16)}Z`;
  const lines = [
    `row scorecard (${scope}, ${analytics.byRow.length} rows, sorted by hours):`,
    header,
    ...(rows.length > 0 ? rows : ["  (no iterations in this window)"]),
  ];
  const alertLines = formatAlerts(analytics.alerts);
  if (alertLines.length > 0) lines.push("", ...alertLines);
  return lines.join("\n");
}

/** Compact health lines appended to `autopilot status` only when an active row has multi-iter load or drift alerts fired. */
export function formatStatusHealth(analytics: JournalAnalytics): string[] {
  const lines: string[] = [];
  const active = analytics.activeRow;
  if (active !== null && active.iters >= 2) {
    lines.push(
      `row ${active.row} load: ${active.iters} iters (${active.hours.toFixed(1)}h), ${active.asks} asks, ${active.replies} replies, ${active.revFail} rev-fail, ${active.ordersClosed} orders closed`,
    );
  }
  for (const alert of analytics.alerts) {
    if (active !== null && alert.startsWith(`active row ${active.row} heavy load:`)) continue;
    lines.push(`alert: ${alert}`);
  }
  return lines;
}
