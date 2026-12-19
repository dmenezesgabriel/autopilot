import { access, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { relative, resolve } from "node:path";
import { runDirFor, runDirOf, splitRepo } from "./ctl.ts";
import { describeChoice } from "./agent-choice.ts";
import { describeNextSession } from "./next-session.ts";
import { EVENTS, EVENT_NAMES, isEventName, type EventName, type EventSpec, type LoopEvent } from "./event-registry.ts";
import { requiredValue } from "./flags.ts";
import { describeGuide } from "./guide.ts";
import { isIgnoredByGit } from "./git-probe.ts";

import { formatSimulation, simulate } from "./simulate.ts";
import { STARTER_WORKFLOW } from "./starter-workflow.ts";
import { readWaitCursor, nextWantedLine, writeWaitCursor } from "./wait.ts";
import { followLines, shouldWake, sizeOf } from "./watch.ts";
import { DEFAULT_WORKFLOW_FILE, executeModeOf, loadWorkflow, type Workflow } from "./workflow.ts";
import { buildWorkflowJsonSchema, formatWorkflowSchema, renderResolvedWorkflowYaml, resolvedWorkflowObject } from "./workflow-schema.ts";
import { summarizeJournal } from "./journal-summary.ts";
import { formatDoctorReport, runDoctor } from "./doctor.ts";
import { formatPs, listWorkers } from "./ps.ts";
import { splitRunDir } from "./ctl.ts";
import { splitFlag } from "./flags.ts";

type Located = { repoRoot: string; workflowPath: string; workflowFlag: string | null; rest: string[] };

/** Takes `--repo` and `--workflow` off the arguments; the workflow defaults to autopilot.yaml in the repository. */
function locate(args: string[]): Located {
  const { repoRoot, rest } = splitRepo(args, process.cwd());
  const named = requiredValue(rest, "--workflow", "a workflow file");
  const left = named === null ? rest : rest.filter((word, at) => word !== "--workflow" && rest[at - 1] !== "--workflow");
  return { repoRoot, workflowPath: resolve(repoRoot, named ?? DEFAULT_WORKFLOW_FILE), workflowFlag: named, rest: left };
}

/** `autopilot validate`: reads the workflow and says what it will do (`--resolved` prints explicit YAML; `--json` prints structured JSON). */
export async function validate(args: string[]): Promise<string> {
  const { repoRoot, workflowPath, rest } = locate(args);
  const resolved = rest.includes("--resolved");
  const json = rest.includes("--json");
  const stray = rest.filter((flag) => flag !== "--resolved" && flag !== "--json");
  if (stray.length > 0) throw new Error(`validate: unknown argument ${JSON.stringify(stray[0])}`);
  if (resolved && json) throw new Error("validate: use either --resolved or --json, not both");
  const workflow = await loadWorkflow(workflowPath, true);
  if (resolved) return renderResolvedWorkflowYaml(workflow, workflowPath);
  const warning = await runDirWarning(repoRoot, workflow.runDir);
  const next = await describeNextSession(runDirOf(repoRoot, workflow), workflow);
  if (json) {
    return JSON.stringify(
      {
        workflowPath,
        schemaVersion: workflow.schemaVersion,
        extends: workflow.extends,
        rulesFiles: workflow.rulesFiles,
        resolved: resolvedWorkflowObject(workflow),
        nextSession: next.map((line) => line.trimStart()),
        ...(warning === null ? {} : { warning: warning.trimStart() }),
      },
      null,
      2,
    );
  }
  return [`${workflowPath}: ok (schema version ${workflow.schemaVersion})`, ...describeWorkflow(workflow), ...next.map((line) => `  ${line.trimStart()}`), ...(warning === null ? [] : [warning])].join("\n");
}

/** `autopilot schema`: lists every customizable autopilot.yaml key and default (`--json` emits JSON Schema Draft 2020-12). */
export function schemaCommand(args: string[]): string {
  const json = args.includes("--json");
  const stray = args.filter((flag) => flag !== "--json");
  if (stray.length > 0) throw new Error(`schema: unknown argument ${JSON.stringify(stray[0])}`);
  return json ? JSON.stringify(buildWorkflowJsonSchema(), null, 2) : formatWorkflowSchema();
}

/** `autopilot doctor`: runs ordered preflight diagnostics for a repository and returns text + exit code. */
export async function doctorCommand(args: string[]): Promise<{ output: string; code: number }> {
  const { runDir: runDirFlag, rest: withoutRunDir } = splitRunDir(args);
  const { repoRoot, workflowFlag, rest } = locate(withoutRunDir);
  const report = await runDoctor(repoRoot, workflowFlag, runDirFlag);
  const output = rest.includes("--json") ? JSON.stringify(report, null, 2) : formatDoctorReport(report);
  return { output, code: report.ok ? 0 : 1 };
}

/** `autopilot ps`: fleet-wide live view of active (and with `--all`, stopped systemd) autopilot workers. */
export async function psCommand(args: string[]): Promise<string> {
  const { value: repoFlag, rest: afterRepo } = splitFlag(args, "--repo", "a repository directory");
  const all = afterRepo.includes("--all") || afterRepo.includes("-a");
  const json = afterRepo.includes("--json");
  const stray = afterRepo.filter((flag) => flag !== "--all" && flag !== "-a" && flag !== "--json");
  if (stray.length > 0) throw new Error(`ps: unknown argument ${JSON.stringify(stray[0])}`);
  const workers = await listWorkers({
    all,
    ...(repoFlag === null ? {} : { repo: resolve(process.cwd(), repoFlag) }),
  });
  return json ? JSON.stringify(workers, null, 2) : formatPs(workers, { all });
}

/**
 * A run directory git does not ignore makes the tree dirty from the first journal line, so the loop's own
 * check asks the agent for a reply after its first commit and waits for it (seen on a real run with
 * `.autopilot-run` and a `.gitignore` that listed `.run/`).
 */
async function runDirWarning(repoRoot: string, runDir: string): Promise<string | null> {
  const inside = relative(repoRoot, resolve(repoRoot, runDir));
  if (inside === "" || inside.startsWith("..")) return null;
  if ((await isIgnoredByGit(repoRoot, `${inside}/events.jsonl`)) !== false) return null;
  return `  warning: run dir ${runDir} is not ignored by git, so the loop's own journal leaves the tree dirty and every session ends in a dirty_tree reply; add "${inside}/" to .gitignore`;
}

function describeWorkflow(workflow: Workflow): string[] {
  const counts = new Map<string, number>();
  for (const handler of workflow.handlers) counts.set(handler.event, (counts.get(handler.event) ?? 0) + 1);
  const handlers = [...counts].map(([event, n]) => `${event} ${n}`).join(", ") || "none";
  const envKeys = Object.keys(workflow.env);
  const rulesText = workflow.rulesFiles.length > 0
    ? `${workflow.rules.length} rule lines (${workflow.rulesFiles.length} rules_files)`
    : `${workflow.rules.length} rule lines`;
  const finishText = workflow.finish.checks.length > 0
    ? `${workflow.finish.checks.length} checks (max retries ${workflow.finish.maxRetries})`
    : `none (max retries ${workflow.finish.maxRetries})`;
  const guardsText = workflow.sessionGuards.length > 0
    ? workflow.sessionGuards.map((g) => g.name).join(", ")
    : "none";
  const maxLoadText = workflow.maxLoad === null ? "" : workflow.maxLoad === 0 ? ", max load off" : `, max load ${workflow.maxLoad}`;
  const queueText = workflow.queue === null
    ? ""
    : `; queue ${workflow.queue.slots} slots, priority ${workflow.queue.priority}, max wait ${workflow.queue.maxWaitMinutes}m`;
  return [
    ...(workflow.extends.length > 0 ? [`  extends: ${workflow.extends.join(" -> ")}`] : []),
    `  prompt ${workflow.prompt}; run dir ${workflow.runDir}; backlog ${describeBacklog(workflow)}`,
    ...(envKeys.length > 0 ? [`  env: ${envKeys.join(", ")}`] : []),
    `  harness ${workflow.harness ?? "claude (default)"}${harnessSummary(workflow)}; plan follow-up ${workflow.planFollowUp ?? "none"}; ${rulesText}`,
    `  preflight: host_check ${workflow.hostCheck ? "on" : "off"} (memory stall ${workflow.memoryStallPct}%, min free ${workflow.minFreeGb} GiB${maxLoadText}), ${workflow.leftover.rules.length} leftover, ${workflow.leftover.wrappers.length} wrappers, ${workflow.reapIgnore.length} reap_ignore${queueText}; limit probe ${workflow.limitProbe}`,
    `  fallback: ${describeFallback(workflow)}`,
    `  finish: ${finishText}; session guards: ${guardsText}`,
    `  answers: on_timeout ${workflow.answers.onTimeout}`,
    `  handlers: ${handlers}`,
    `  wake: ${workflow.wake.join(", ")}`,
  ];
}

/** `autopilot events`: every event a handler can name, with the fields its `when` can read. */
export function events(args: string[]): string {
  if (args.includes("--json")) return JSON.stringify(EVENTS, null, 2);
  return EVENT_NAMES.map((name) => eventLine(name, EVENTS[name])).join("\n");
}

function eventLine(name: string, spec: EventSpec): string {
  return `${name.padEnd(26)}${spec.kind.padEnd(10)}${spec.fields.join(", ").padEnd(52)}${spec.means}`;
}

/** `autopilot init`: writes a starter autopilot.yaml; an existing one is never overwritten without `--force`. */
export async function init(args: string[]): Promise<string> {
  const { workflowPath } = locate(args);
  const exists = await access(workflowPath).then(() => true, () => false);
  if (exists && !args.includes("--force")) throw new Error(`${workflowPath} already exists; --force replaces it`);
  await writeFile(workflowPath, STARTER_WORKFLOW);
  return `wrote ${workflowPath}; edit it, then \`autopilot validate\`. Orchestrating the loop? \`autopilot guide\` says how`;
}

/**
 * `autopilot guide`: the orchestrator's brief for this repository, generated from the installed build, the
 * workflow and the event registry. It is how a new orchestrator session learns the protocol without being
 * told a file path, and why it has no reason to write a runbook into the worker's tree.
 */
export async function guide(args: string[]): Promise<string> {
  const { repoRoot, workflowPath, workflowFlag } = locate(args);
  const workflow = await loadWorkflow(workflowPath, false);
  const runDir = await runDirFor(repoRoot, workflowFlag);
  const next = await describeNextSession(runDirOf(repoRoot, workflow), workflow);
  return describeGuide({
    repoRoot,
    version: await readVersion(),
    runDir: runDir.path,
    runDirIgnored: (await runDirWarning(repoRoot, workflow.runDir)) === null,
    backlog: describeBacklog(workflow),
    nextSession: next.map((line) => line.trimStart()),
    wake: workflow.wake,
    packagedDoc: fileURLToPath(new URL("../docs/ORCHESTRATOR.md", import.meta.url)),
  });
}

/** `autopilot simulate`: replays the repository's journal through its workflow, running nothing. */
export async function simulateCommand(args: string[]): Promise<string> {
  const { repoRoot, workflowPath, workflowFlag } = locate(args);
  const runDir = await runDirFor(repoRoot, workflowFlag);
  const workflow = await loadWorkflow(workflowPath, true);
  const result = simulate(await runDir.readEvents(), workflow);
  return args.includes("--json") ? JSON.stringify(result, null, 2) : formatSimulation(result);
}

/** `autopilot pending`: the questions and replies still waiting, each with its full event, as JSON. */
export async function pending(args: string[]): Promise<string> {
  const { repoRoot, workflowFlag } = locate(args);
  const journal = await (await runDirFor(repoRoot, workflowFlag)).readEvents();
  const asks = summarizeJournal(journal).open?.pending ?? [];
  const eventOf = (id: string): LoopEvent | undefined => [...journal].reverse().find((e) => e["id"] === id && e.type.startsWith("needs_"));
  return JSON.stringify(asks.map((ask) => ({ ...ask, event: eventOf(ask.id) ?? null })), null, 2);
}

/**
 * `autopilot watch`: prints, as one JSON line each, the events an orchestrator must act on: those in the
 * workflow's wake list that no handler answered. `--types a,b` replaces the list; `--from-start` replays
 * the journal first. Meant for a Monitor.
 */
export async function watch(args: string[], out: (line: string) => void, signal: AbortSignal): Promise<void> {
  const { repoRoot, workflowPath, workflowFlag, rest } = locate(args);
  const runDir = await runDirFor(repoRoot, workflowFlag);
  const workflow = await loadWorkflow(workflowPath, false);
  const wake = wakeTypesOf(rest, workflow);
  await followLines(`${runDir.path}/events.jsonl`, (line) => {
    const event = parseLine(line);
    if (event !== null && shouldWake(event, wake)) out(line);
  }, { fromStart: rest.includes("--from-start"), pollMs: 1000, signal });
}

/**
 * The events `watch` and `wait` wake for: those `--types a,b` names (or `+a,-b` modifiers applied to the
 * workflow's wake list), else the workflow's wake list.
 *
 * @example wakeTypesOf(["--types", "+iteration_done"], workflow) // => [...workflow.wake, "iteration_done"]
 */
function wakeTypesOf(rest: string[], workflow: Workflow): readonly EventName[] {
  const types = requiredValue(rest, "--types", "a comma-separated list of event names");
  return types === null ? workflow.wake : parseWatchTypes(types, workflow.wake);
}

/**
 * Validates `--types` against the event registry so typos and retired event names fail fast.
 * Accepts either a replacement list (`a,b`) or relative modifiers (`+a,-b`) against the workflow's wake list,
 * so orchestrators can add `iteration_done` without hand-listing (or accidentally dropping) default escalations.
 */
function parseWatchTypes(raw: string, base: readonly EventName[]): EventName[] {
  const parts = raw.split(",").map((name) => name.trim());
  const isModifier = (part: string): boolean => part.startsWith("+") || part.startsWith("-");
  const hasModifier = parts.some(isModifier);
  const hasPlain = parts.some((part) => !isModifier(part));
  if (hasModifier && hasPlain) {
    throw new Error("--types: cannot mix +event/-event modifiers with a replacement list");
  }
  const names = parts.map((part) => (hasModifier ? part.slice(1) : part));
  const unknown = names.filter((name) => !isEventName(name));
  if (unknown.length > 0) {
    const quoted = unknown.map((name) => JSON.stringify(name)).join(", ");
    throw new Error(`--types: unknown event ${quoted} (${EVENT_NAMES.length} known; see \`autopilot events\`)`);
  }
  if (!hasModifier) return names as EventName[];
  const selected = new Set<EventName>(base);
  for (const part of parts) {
    const name = part.slice(1) as EventName;
    if (part.startsWith("+")) selected.add(name);
    else selected.delete(name);
  }
  return [...selected];
}

/** `--timeout` in seconds, 270 by default: the longest single wait a Devin orchestrator has been seen to block on. */
const DEFAULT_WAIT_SECONDS = 270;

/**
 * `autopilot wait`: prints the next event the orchestrator must act on and returns, so one model
 * request is spent per wake-up instead of one per look at the journal. Exit 0 with the event line,
 * or 124 (GNU `timeout`'s code) and no stdout when `--timeout` seconds pass without one. The cursor
 * in the run directory makes consecutive calls lossless: an event written between two calls is
 * delivered by the next one. `watch` stays for a Monitor that can hold a stream open.
 */
export async function waitCommand(args: string[], out: (line: string) => void, say: (text: string) => void, signal: AbortSignal): Promise<number> {
  const { repoRoot, workflowPath, workflowFlag, rest } = locate(args);
  const runDir = await runDirFor(repoRoot, workflowFlag);
  const workflow = await loadWorkflow(workflowPath, false);
  const seconds = parseSeconds(requiredValue(rest, "--timeout", "a number of seconds"));
  const journal = `${runDir.path}/events.jsonl`;
  const cursorPath = `${runDir.path}/wait.cursor`;
  // --from-now is for the first wait of a session that just read status and pending: a cursor an earlier
  // session left can be weeks behind (2026-12-12, two orchestrators), and replaying from it is old news.
  const saved = rest.includes("--from-now") ? null : await readWaitCursor(cursorPath);
  const start = saved ?? (await sizeOf(journal));
  const wake = wakeTypesOf(rest, workflow);
  const wanted = (line: string): boolean => {
    const event = parseLine(line);
    return event !== null && shouldWake(event, wake);
  };
  const found = await nextWantedLine(journal, start, wanted, { timeoutMs: seconds * 1000, pollMs: 1000, signal });
  await writeWaitCursor(cursorPath, found.offset);
  if (found.line === null) return (say(`no event that needs you in ${seconds} s; run \`autopilot wait\` again`), 124);
  return (out(found.line), 0);
}

function parseSeconds(value: string | null): number {
  if (value === null) return DEFAULT_WAIT_SECONDS;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`--timeout needs a number of seconds, got ${JSON.stringify(value)}`);
  return seconds;
}

function parseLine(line: string): LoopEvent | null {
  try {
    return JSON.parse(line) as LoopEvent;
  } catch {
    return null;
  }
}

export async function readVersion(): Promise<string> {
  const text = await readFile(new URL("../package.json", import.meta.url), "utf8");
  return (JSON.parse(text) as { version: string }).version;
}

function harnessSummary(workflow: Workflow): string {
  const set = Object.entries(workflow.harnesses).map(([name, s]) => `${name}: model ${s.model ?? "default"}, effort ${s.effort ?? "default"}, execute mode ${describeExecuteMode(workflow, name)}`);
  return set.length === 0 ? "" : ` (${set.join("; ")})`;
}

/** The mode itself, never "default": agy has a mode by that name, and a harness's own mode has a name of its own. */
function describeExecuteMode(workflow: Workflow, harness: string): string {
  const { mode, own } = executeModeOf(workflow, harness);
  return own ? `${mode} (the harness's own)` : mode;
}

function describeBacklog(workflow: Workflow): string {
  const { backlog } = workflow;
  if (backlog.source === "command") return `from a command (${typeof backlog.command === "string" ? backlog.command : backlog.command.join(" ")}), ${backlog.timeoutMs / 1000}s limit`;
  return `${backlog.file} (marker ${JSON.stringify(backlog.marker)})`;
}

function describeFallback(workflow: Workflow): string {
  const fb = workflow.fallback;
  if (fb === null) return "none";
  const chain = fb.chain.map((choice) => describeChoice(choice)).join(" → ");
  return `${chain} (rotates on waits over ${fb.minWaitMs / 60_000}m; resets it cannot read re-probe after ${fb.retryAfterMs / 60_000}m)`;
}
