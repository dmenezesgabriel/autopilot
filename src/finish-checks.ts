import { join } from "node:path";
import { checkCommandDetailed, type RunContext } from "./command-runner.ts";
import { placeholdersIn, render } from "./conditions.ts";
import { messageOf } from "./error-message.ts";
import type { LoopEvent } from "./event-registry.ts";
import { asObject, fail, lines, list, number, onlyKeys, optionalText, regex, text, type Obj } from "./shape.ts";
import { WORKFLOW_DEFAULTS } from "./workflow-defaults.ts";

/** One deterministic invariant checked before an iteration finishes, while the live session can still fix it. */
export type FinishCheck = {
  name: string;
  command: string | string[];
  timeoutMs: number;
  /** Optional path regexes against `git diff --name-only <startHead>..HEAD`; empty runs on every finish. */
  whenChanged: RegExp[];
  env?: Record<string, string>;
  cwd?: string;
};

/** The workflow's `finish:` section: bounded pre-finish invariants and how many reminder turns they may trigger. */
export type FinishConfig = {
  maxRetries: number;
  checks: FinishCheck[];
};

export type FinishCheckFailure = {
  name: string;
  findings: string;
};

export type FinishCheckPorts = {
  changedFiles(startHead: string, head: string): Promise<string[]>;
  runCheck(
    command: string | string[],
    event: LoopEvent,
    timeoutMs: number,
    context: RunContext,
  ): Promise<string | null>;
  emit(event: LoopEvent): Promise<void>;
};

export type FinishCheckInput = {
  repoRoot: string;
  runDir: string;
  startHead: string;
  head: string;
  row?: string;
  workflowEnv?: Record<string, string>;
};

const DEFAULT_MAX_RETRIES = WORKFLOW_DEFAULTS.finish.maxRetries;
const DEFAULT_TIMEOUT_SECONDS = WORKFLOW_DEFAULTS.finish.timeoutSeconds;
const ALLOWED_PLACEHOLDERS = new Set(["head", "start_head", "row", "repo", "run_dir"]);

export const EMPTY_FINISH_CONFIG: FinishConfig = { maxRetries: DEFAULT_MAX_RETRIES, checks: [] };

/**
 * Parses the `finish:` section of `autopilot.yaml`. Every key and placeholder is validated at load time
 * so typos fail in `autopilot validate` rather than mid-iteration.
 */
export function parseFinishConfig(raw: unknown, where: string, parseEnv: (value: unknown, at: string) => Record<string, string>): FinishConfig {
  if (raw === undefined) return EMPTY_FINISH_CONFIG;
  const obj = asObject(raw, where);
  onlyKeys(obj, ["max_retries", "checks"], where);
  const maxRetries = parseMaxRetries(obj, where);
  const checks = list(obj, "checks", where).map((entry, at) => parseFinishCheck(entry, `${where}.checks[${at}]`, at, parseEnv));
  return { maxRetries, checks };
}

function parseMaxRetries(obj: Obj, where: string): number {
  const value = number(obj, "max_retries", where, DEFAULT_MAX_RETRIES);
  if (!Number.isInteger(value) || value < 1) return fail(`${where}.max_retries`, "an integer 1 or above", value);
  return value;
}

function parseFinishCheck(
  raw: unknown,
  where: string,
  at: number,
  parseEnv: (value: unknown, at: string) => Record<string, string>,
): FinishCheck {
  const obj = asObject(raw, where);
  onlyKeys(obj, ["name", "command", "timeout_seconds", "when_changed", "env", "cwd"], where);
  const name = text(obj, "name", where, `finish#${at}`);
  const command = parseCommand(obj["command"], `${where}.command`);
  const seconds = number(obj, "timeout_seconds", where, DEFAULT_TIMEOUT_SECONDS);
  if (seconds <= 0) return fail(`${where}.timeout_seconds`, "a number above 0", seconds);
  const whenChanged = lines(obj, "when_changed", where).map((pattern, idx) => regex(pattern, `${where}.when_changed[${idx}]`));
  const env = obj["env"] === undefined ? undefined : parseEnv(obj["env"], `${where}.env`);
  const cwd = optionalText(obj, "cwd", where) ?? undefined;
  return {
    name,
    command,
    timeoutMs: seconds * 1000,
    whenChanged,
    ...(env === undefined ? {} : { env }),
    ...(cwd === undefined ? {} : { cwd }),
  };
}

function parseCommand(value: unknown, where: string): string | string[] {
  if (typeof value === "string" && value !== "") {
    if (placeholdersIn(value).length > 0) {
      return fail(where, "no {{field}} placeholders in a shell string; use an argument list or read $AUTOPILOT_* from env", value);
    }
    return value;
  }
  if (!Array.isArray(value) || value.length === 0 || !value.every((word) => typeof word === "string")) {
    return fail(where, "a shell text or a non-empty argument list", value);
  }
  for (const word of value) {
    for (const field of placeholdersIn(word)) {
      if (!ALLOWED_PLACEHOLDERS.has(field)) {
        return fail(where, `a known placeholder (${[...ALLOWED_PLACEHOLDERS].join(", ")})`, field);
      }
    }
  }
  return value;
}

/**
 * Evaluates every applicable finish check in order and returns all violations (`exit 1`) in one pass so the
 * agent receives the complete list in one turn. A broken check (`exit >= 2`, missing binary, timeout) is
 * journaled as `finish_check_error` and skipped rather than crashing the loop.
 */
export async function evaluateFinishChecks(
  checks: readonly FinishCheck[],
  input: FinishCheckInput,
  ports: FinishCheckPorts,
): Promise<FinishCheckFailure[]> {
  if (checks.length === 0) return [];
  const changed = checks.some((check) => check.whenChanged.length > 0)
    ? await readChangedSafe(input, ports)
    : null;
  const event: LoopEvent = {
    type: "finish_check_failed",
    head: input.head,
    start_head: input.startHead,
    row: input.row ?? "",
    repo: input.repoRoot,
    run_dir: input.runDir,
  };
  const failures: FinishCheckFailure[] = [];
  for (const check of checks) {
    if (!matchesChanged(check.whenChanged, changed)) continue;
    const command = renderCommand(check.command, event);
    const context: RunContext = {
      repoRoot: input.repoRoot,
      runDir: input.runDir,
      ...(check.cwd === undefined ? {} : { cwd: check.cwd }),
      env: {
        ...(input.workflowEnv ?? {}),
        ...(check.env ?? {}),
        AUTOPILOT_START_HEAD: input.startHead,
        AUTOPILOT_HEAD: input.head,
        AUTOPILOT_JOURNAL: join(input.runDir, "events.jsonl"),
        ...(input.row === undefined ? {} : { AUTOPILOT_ROW: input.row }),
      },
    };
    try {
      const findings = await ports.runCheck(command, event, check.timeoutMs, context);
      if (findings !== null) failures.push({ name: check.name, findings });
    } catch (error) {
      await ports.emit({ type: "finish_check_error", check: check.name, error: messageOf(error) });
    }
  }
  return failures;
}

async function readChangedSafe(input: FinishCheckInput, ports: FinishCheckPorts): Promise<string[] | null> {
  try {
    return await ports.changedFiles(input.startHead, input.head);
  } catch (error) {
    await ports.emit({ type: "finish_check_error", check: "when_changed", error: messageOf(error) });
    return null;
  }
}

function matchesChanged(patterns: readonly RegExp[], changed: readonly string[] | null): boolean {
  if (patterns.length === 0 || changed === null) return true;
  return changed.some((path) => patterns.some((pattern) => pattern.test(path)));
}

function renderCommand(command: string | string[], event: LoopEvent): string | string[] {
  return typeof command === "string" ? command : command.map((word) => render(word, event));
}

/** Formats all failed finish checks into one direct, actionable in-session prompt. */
export function formatFinishFailurePrompt(failures: readonly FinishCheckFailure[]): string {
  const details = failures.map((failure) => `[${failure.name}]\n${failure.findings}`).join("\n\n");
  return `Finish check(s) failed before this iteration can complete:\n\n${details}\n\nFix what failed, commit the fix with a clean tree, and stop.`;
}

/** Default production check runner backed by `checkCommandDetailed`. */
export const runFinishCheckCommand: FinishCheckPorts["runCheck"] = async (command, event, timeoutMs, context) => {
  const { findings } = await checkCommandDetailed(command, event, timeoutMs, context);
  return findings;
};
