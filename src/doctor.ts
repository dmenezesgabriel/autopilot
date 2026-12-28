import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { resolveChoice } from "./agent-choice.ts";
import { DEFAULT_AGENT, profileFor } from "./agents/index.ts";
import { readNextRow } from "./backlog-source.ts";
import { captureFirstLine } from "./command-runner.ts";
import { runContextFor, type RunContext } from "./ctl.ts";
import { messageOf } from "./error-message.ts";
import { GitCli, isIgnoredByGit } from "./git-probe.ts";
import { readTextIfPresent } from "./optional-file.ts";
import { isNearDiskFloor, readHostReadings, readProcEntries } from "./preflight.ts";
import { isProcessAlive } from "./run-dir.ts";
import { commandFor } from "./session.ts";
import { inspectWorktrees } from "./worktrees.ts";

export type CheckStatus = "ok" | "warn" | "fail";
export type DoctorCheck = { name: string; status: CheckStatus; detail: string };
export type DoctorReport = { ok: boolean; checks: DoctorCheck[] };

const GIB = 1024 ** 3;

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Finds an executable path (absolute, relative with slash, or searched along PATH). */
export async function resolveExecutable(command: string, pathEnv: string = process.env["PATH"] ?? ""): Promise<string | null> {
  if (command.includes("/") || isAbsolute(command)) {
    return (await isExecutable(command)) ? command : null;
  }
  for (const dir of pathEnv.split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, command);
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

async function checkGit(repoRoot: string): Promise<DoctorCheck> {
  try {
    const head = await new GitCli(repoRoot).head();
    return { name: "git", status: "ok", detail: `HEAD ${head.slice(0, 8)}` };
  } catch (error) {
    return { name: "git", status: "fail", detail: messageOf(error) };
  }
}

async function checkHarness(context: RunContext): Promise<DoctorCheck> {
  if (context.workflow === null) {
    return { name: "harness", status: "warn", detail: "skipped because workflow did not read" };
  }
  try {
    const override = await context.runDir.readChoice();
    const choice = resolveChoice(override, context.workflow, DEFAULT_AGENT);
    const profile = profileFor(choice.agent);
    const cmd = commandFor(profile.name, null, context.workflow.harnesses, profile.defaultCommand);
    const resolved = await resolveExecutable(cmd);
    if (resolved === null) {
      return { name: "harness", status: "fail", detail: `${profile.name} executable ${JSON.stringify(cmd)} not found on PATH` };
    }
    return { name: "harness", status: "ok", detail: `${profile.name} -> ${resolved}` };
  } catch (error) {
    return { name: "harness", status: "fail", detail: messageOf(error) };
  }
}

async function checkDisk(context: RunContext): Promise<DoctorCheck> {
  const minFreeGb = context.workflow?.minFreeGb ?? 1;
  const diskTarget = (await access(context.runDir.path).then(() => true, () => false))
    ? context.runDir.path
    : resolve(context.runDir.path, "..");
  const readings = await readHostReadings(diskTarget);
  const runGb = readings.freeBytes === null || readings.freeBytes === undefined ? null : readings.freeBytes / GIB;
  const tmpGb = readings.tmpFreeBytes === null || readings.tmpFreeBytes === undefined ? null : readings.tmpFreeBytes / GIB;
  const spaces = [
    runGb === null ? "run_dir unreadable" : `run_dir ${runGb.toFixed(1)} GiB free`,
    tmpGb === null ? "/tmp unreadable" : `/tmp ${tmpGb.toFixed(1)} GiB free${readings.tmpInMemory ? " (RAM, not disk)" : ""}`,
  ].join(", ");
  const detail = `${spaces} ${minFreeGb > 0 ? `(floor ${minFreeGb} GiB)` : "(floor disabled)"}`;
  if (minFreeGb <= 0) return { name: "disk", status: "ok", detail };
  const lowest = [runGb, tmpGb].filter((v): v is number => v !== null);
  if (lowest.some((v) => v < minFreeGb)) return { name: "disk", status: "fail", detail };
  if (lowest.some((v) => isNearDiskFloor(v * GIB, minFreeGb))) return { name: "disk", status: "warn", detail: `${detail} — approaching floor` };
  return { name: "disk", status: "ok", detail };
}

async function checkWorktrees(repoRoot: string): Promise<DoctorCheck> {
  try {
    const trees = await inspectWorktrees(repoRoot, { nowMs: Date.now(), processes: await readProcEntries() });
    const finished = trees.filter(({ state }) => state === "finished").length;
    const detail = `${trees.length} linked, ${finished} finished`;
    if (finished === 0) return { name: "worktrees", status: "ok", detail };
    return { name: "worktrees", status: "warn", detail: `${detail}: \`autopilot worktrees\` says which can go` };
  } catch (error) {
    return { name: "worktrees", status: "warn", detail: messageOf(error) };
  }
}

async function checkGitignore(repoRoot: string, runDirPath: string): Promise<DoctorCheck> {
  const inside = relative(repoRoot, runDirPath);
  if (inside === "" || inside.startsWith("..")) {
    return { name: "gitignore", status: "ok", detail: `${runDirPath} is outside repository tree` };
  }
  const ignored = await isIgnoredByGit(repoRoot, `${inside}/events.jsonl`);
  if (ignored === false) {
    return { name: "gitignore", status: "warn", detail: `${inside}/ is NOT ignored by git; add it to .gitignore` };
  }
  return { name: "gitignore", status: "ok", detail: `${inside}/ ignored by git` };
}

async function checkBacklog(repoRoot: string, context: RunContext): Promise<DoctorCheck> {
  if (context.workflow === null) {
    return { name: "backlog", status: "warn", detail: "skipped because workflow did not read" };
  }
  try {
    const row = await readNextRow(context.workflow.backlog, repoRoot, {
      readText: readTextIfPresent,
      firstLine: captureFirstLine,
    });
    return {
      name: "backlog",
      status: "ok",
      detail: row === null ? "exhausted (no open marker)" : `next row: ${row}`,
    };
  } catch (error) {
    return { name: "backlog", status: "fail", detail: messageOf(error) };
  }
}

async function checkLoop(context: RunContext): Promise<DoctorCheck> {
  const [pid, paused] = await Promise.all([context.runDir.lockHolder(), context.runDir.readPause()]);
  const pauseNote = paused === null ? "" : ` (paused: ${paused.reason ?? "by operator"})`;
  if (pid === null) return { name: "loop", status: "ok", detail: `idle${pauseNote}` };
  if (isProcessAlive(pid)) return { name: "loop", status: "ok", detail: `running (pid ${pid})${pauseNote}` };
  return { name: "loop", status: "warn", detail: `stale lock pid ${pid} is not running${pauseNote}` };
}

/**
 * Runs ordered preflight & environment diagnostics for a repository (`autopilot doctor`),
 * checking workflow validity, git HEAD, harness executable, disk + /tmp free space, linked worktrees, gitignore, backlog, and loop lock.
 */
export async function runDoctor(
  repoRoot: string,
  workflowFlag: string | null = null,
  runDirFlag: string | null = null,
): Promise<DoctorReport> {
  let context: RunContext;
  try {
    context = await runContextFor(repoRoot, workflowFlag, runDirFlag);
  } catch (error) {
    const checks: DoctorCheck[] = [
      { name: "workflow", status: "fail", detail: messageOf(error) },
      await checkGit(repoRoot),
    ];
    return { ok: false, checks };
  }

  const wf = context.workflow;
  const workflowCheck: DoctorCheck = wf === null
    ? { name: "workflow", status: "fail", detail: context.problem ?? "workflow could not be read" }
    : {
        name: "workflow",
        status: "ok",
        detail: `schema version ${wf.schemaVersion} (${wf.rules.length} ${wf.rules.length === 1 ? "rule" : "rules"}, ${wf.handlers.length} ${wf.handlers.length === 1 ? "handler" : "handlers"}${Object.keys(wf.env).length > 0 ? `, ${Object.keys(wf.env).length} env vars` : ""})`,
      };

  const checks: DoctorCheck[] = [
    workflowCheck,
    await checkGit(repoRoot),
    await checkHarness(context),
    await checkDisk(context),
    await checkWorktrees(repoRoot),
    await checkGitignore(repoRoot, context.runDir.path),
    await checkBacklog(repoRoot, context),
    await checkLoop(context),
  ];

  return { ok: checks.every((check) => check.status !== "fail"), checks };
}

/** Formats a {@link DoctorReport} as a compact status checklist. */
export function formatDoctorReport(report: DoctorReport): string {
  const counts = { ok: 0, warn: 0, fail: 0 };
  for (const check of report.checks) counts[check.status] += 1;
  const summary = report.ok ? "ok" : "failed";
  const lines = [
    `autopilot doctor: ${summary} (${report.checks.length} checks: ${counts.ok} ok, ${counts.warn} warn, ${counts.fail} fail)`,
  ];
  for (const check of report.checks) {
    const tag = `[${check.status}]`.padEnd(7);
    lines.push(`  ${tag} ${check.name.padEnd(10)} ${check.detail}`);
  }
  return lines.join("\n");
}
