import { messageOf } from "./error-message.ts";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { AGENT_NAMES, profileFor } from "./agents/index.ts";
import { applyWakeSpec, defaultWakeEvents, parseWakeEntries, resolveWakeEvents, type EventName } from "./event-registry.ts";
import { asObject, bool, fail, lines, list, number, onlyKeys, optionalText, oneOf, regex, text, type Obj } from "./shape.ts";
import type { WrapperRule } from "./process-wrapper.ts";
import { sameChoice, type AgentChoice, type HarnessSettings } from "./agent-choice.ts";
import type { FallbackChain } from "./rotation.ts";
import { parseHandlers, type Handler } from "./workflow-handlers.ts";
import { readYaml } from "./yaml-reader.ts";
import { parsePlanStages } from "./plan-stages.ts";
import type { LimitProbeKind } from "./limit-probe.ts";
import { parseFinishConfig, type FinishConfig } from "./finish-checks.ts";
import { hostPolicyPath, readHostPolicy } from "./host-policy.ts";
import { defaultHostQueueDir, type HostQueueConfig } from "./host-queue.ts";
import { parseSessionGuards, type SessionGuard } from "./session-guards.ts";
import type { AnswerTimeoutPolicy } from "./mailbox.ts";
import { WORKFLOW_DEFAULTS } from "./workflow-defaults.ts";

/** A process a finished session leaves behind: its command line matches `match` and, when given, `alsoMatch` too. */
export type LeftoverRule = { match: RegExp; alsoMatch: RegExp | null };

/** Which source tells the loop whether the live account can take a request again after a rejection. */

/**
 * Everything a repository decides about its loop. The engine is the same for every repository; this is
 * read from the repository's own `autopilot.yaml`, again at the start of each iteration.
 */
export type Workflow = {
  /** The schema version the file declared; always {@link WORKFLOW_SCHEMA_VERSION}, since a file of another version is refused. */
  schemaVersion: number;
  /** Files merged underneath this one, in merge order: the host policy when there is one, then the `extends:` bases. */
  extends: string[];
  prompt: string;
  runDir: string;
  /** Where the next row comes from; exactly one source, chosen by `backlog.source`. */
  backlog: Backlog;
  /**
   * The harness that drives sessions when no flag and no `autopilot use` chose (null: the loop's default),
   * and each harness's own model, effort and executable. A flag or `autopilot use` overrides one field at a time.
   */
  harness: string | null;
  harnesses: Record<string, HarnessSettings>;
  planFollowUp: string | null;
  /** Per harness, the mode an approved plan is carried out in; a harness left out uses its own default (bypass, auto or build by name). */
  executeModes: Record<string, string>;
  rules: string[];
  /** Paths of external rule files declared in `rules_files:` (loaded into `rules` by `loadWorkflow`). */
  rulesFiles: string[];
  /** Default environment variables passed to every workflow `run`/`check` hook (overridden by per-action `env:`). */
  env: Record<string, string>;
  leftover: { rules: LeftoverRule[]; wrappers: WrapperRule[] };
  /** Process patterns exempted from end-of-session reaping (shared host daemons such as adb or Gradle). */
  reapIgnore: LeftoverRule[];
  /** Whether a busy host (load above max_load/cores, tasks stalled for memory, low memory, low disk) holds a new session back. */
  hostCheck: boolean;
  /** 1-minute load ceiling before holding a new session; null uses CPU core count, 0 disables the load check while keeping memory/disk checks active. */
  maxLoad: number | null;
  /** A new session waits while tasks stalled for memory more than this share (%) of the last minute; 0 waits on any stall. */
  memoryStallPct: number;
  /** A new session waits while free disk space on the run directory's volume is below this many GiB; 0 disables the check. */
  minFreeGb: number;
  /** A new session waits while available memory is below this many GiB; 0 disables the check. */
  minAvailableGb: number;
  /** Optional host-wide priority queue & slot cap (`preflight.queue`); null when omitted or `slots: 0`. */
  queue: HostQueueConfig | null;
  limitProbe: LimitProbeKind;
  /** The choices a limit rotates through, in priority order; null sleeps or halts as it always did. */
  fallback: FallbackChain | null;
  /** The events a watching orchestrator is woken for. */
  wake: EventName[];
  handlers: Handler[];
  /** Deterministic pre-finish checks run before `iteration_done` while the live session can still fix violations. */
  finish: FinishConfig;
  /** Crash-safe host/device baseline capture, restore, and verify guards around every session. */
  sessionGuards: SessionGuard[];
  /** Policy when a `needs_answer` question stays unanswered past `defaultAfterMs`. */
  answers: { onTimeout: AnswerTimeoutPolicy };
};

/**
 * The next row is read from a markdown table row that carries `marker` in `file`, or from the first line a
 * `command` prints. In both, nothing found means no row is left, and a source that cannot be read is an error.
 */
export type Backlog =
  | { source: "markdown"; file: string; marker: string }
  | { source: "command"; command: string | string[]; timeoutMs: number };

/**
 * The schema version this autopilot reads, and the only one so far. A file states its own `version`; the
 * key is required, because a file that does not say which schema it is written for cannot be told apart from
 * one written for a later schema that happens to omit it. It changes only when a key is renamed or removed or its
 * meaning changes; a new optional key does not change it.
 */
export const WORKFLOW_SCHEMA_VERSION = WORKFLOW_DEFAULTS.schemaVersion;

export const DEFAULT_WORKFLOW_FILE = WORKFLOW_DEFAULTS.file;

const DEFAULT_RUN_DIR_NAME = WORKFLOW_DEFAULTS.runDir;
export const WORKFLOW_TOP_KEYS = [
  "version",
  "prompt",
  "run_dir",
  "backlog",
  "harness",
  "harnesses",
  "plan",
  "rules",
  "rules_files",
  "env",
  "extends",
  "preflight",
  "limits",
  "wake",
  "on",
  "finish",
  "session",
  "answers",
] as const;

/** Parses a YAML `env:` mapping of string keys to string values; empty when omitted. */
export function parseEnvMap(raw: unknown, where: string): Record<string, string> {
  if (raw === undefined) return {};
  const obj = asObject(raw, where);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value !== "string") fail(`${where}.${key}`, "a string", value);
    env[key] = value;
  }
  return env;
}

/**
 * Reads a workflow over the defaults. A key the loop does not know, a value of the wrong shape or an
 * event it has never emitted is an error that names its path, so a typo never silently runs a default.
 *
 * @example
 * parseWorkflow("version: 1\nbacklog: { marker: '**open ← next' }", "autopilot.yaml").backlog.marker; // "**open ← next"
 */
export function parseWorkflow(source: string, name: string): Workflow {
  return parseWorkflowObject(asObject(readYaml(source, name) ?? {}, name), name);
}

function parseWorkflowObject(raw: Obj, name: string, extendedFrom?: string[]): Workflow {
  onlyKeys(raw, WORKFLOW_TOP_KEYS, name);
  const schemaVersion = checkedSchemaVersion(raw, name);
  const declaredExtends = lines(raw, "extends", name);
  const plan = section(raw, "plan", ["follow_up", "stages"], name);
  const preflight = section(raw, "preflight", ["leftover", "wrappers", "reap_ignore", "host_check", "max_load", "memory_stall_pct", "min_free_gb", "min_available_gb", "queue"], name);
  const limits = section(raw, "limits", ["probe", "fallback"], name);
  const answers = section(raw, "answers", ["on_timeout"], name);
  const harnesses = harnessTable(raw, name);
  return {
    schemaVersion,
    extends: extendedFrom ?? declaredExtends,
    prompt: text(raw, "prompt", name, WORKFLOW_DEFAULTS.prompt),
    runDir: text(raw, "run_dir", name, DEFAULT_RUN_DIR_NAME),
    backlog: parseBacklog(raw, name),
    harness: harnessName(raw["harness"] ?? null, `${name}.harness`),
    harnesses,
    planFollowUp: parsePlanStages(plan, `${name}.plan`).send,
    executeModes: executeModes(raw, name),
    rules: lines(raw, "rules", name),
    rulesFiles: lines(raw, "rules_files", name),
    env: parseEnvMap(raw["env"], `${name}.env`),
    leftover: { rules: patternRules(preflight, "leftover", name), wrappers: wrapperRules(preflight, name) },
    reapIgnore: patternRules(preflight, "reap_ignore", name),
    hostCheck: bool(preflight, "host_check", `${name}.preflight`, WORKFLOW_DEFAULTS.preflight.hostCheck),
    maxLoad: maxLoadLimit(preflight, `${name}.preflight`),
    memoryStallPct: stallLimit(preflight, `${name}.preflight`),
    minFreeGb: gibFloor(preflight, "min_free_gb", `${name}.preflight`, WORKFLOW_DEFAULTS.preflight.minFreeGb),
    minAvailableGb: gibFloor(preflight, "min_available_gb", `${name}.preflight`, WORKFLOW_DEFAULTS.preflight.minAvailableGb),
    queue: parseHostQueue(preflight, `${name}.preflight`),
    limitProbe: oneOf(limits, "probe", `${name}.limits`, ["cam", "none"], WORKFLOW_DEFAULTS.limits.probe),
    fallback: parseFallback(limits, harnesses, name),
    wake: wakeEvents(raw, name),
    handlers: parseHandlersAt(raw, name),
    finish: parseFinishConfig(raw["finish"], `${name}.finish`, parseEnvMap),
    sessionGuards: parseSessionGuards(raw["session"], `${name}.session`, parseEnvMap),
    answers: {
      onTimeout: oneOf(answers, "on_timeout", `${name}.answers`, ["default", "wait"], WORKFLOW_DEFAULTS.answers.onTimeout),
    },
  };
}

/**
 * The file's `version`, which must be present, an integer, and the one this autopilot reads. Each refusal says
 * what to do: a file from a newer schema needs a newer autopilot, and one with no version needs the key.
 *
 * @example
 * checkedSchemaVersion({ version: 1 }, "autopilot.yaml"); // 1
 */
function checkedSchemaVersion(raw: Obj, name: string): number {
  const where = `${name}.version`;
  const version = raw["version"];
  if (version === undefined) {
    throw new Error(`${name}: version is missing; add "version: ${WORKFLOW_SCHEMA_VERSION}" as the first key (the schema version this autopilot reads)`);
  }
  if (typeof version === "number" && Number.isInteger(version) && version > WORKFLOW_SCHEMA_VERSION) {
    throw new Error(`${where}: ${version} is newer than the schema this autopilot reads (${WORKFLOW_SCHEMA_VERSION}); upgrade autopilot, or write this file for version ${WORKFLOW_SCHEMA_VERSION}`);
  }
  if (version !== WORKFLOW_SCHEMA_VERSION) return fail(where, `the integer ${WORKFLOW_SCHEMA_VERSION}`, version);
  return version;
}

function parseHandlersAt(raw: Obj, name: string): Handler[] {
  try {
    return parseHandlers(raw["on"]);
  } catch (error) {
    throw new Error(`${name}: ${messageOf(error)}`);
  }
}

function section(raw: Obj, key: string, allowed: readonly string[], name: string): Obj {
  const obj = asObject(raw[key] ?? {}, `${name}.${key}`);
  onlyKeys(obj, allowed, `${name}.${key}`);
  return obj;
}

const BACKLOG_KEYS = { markdown: ["file", "marker"], command: ["command", "timeout_seconds"] } as const;
const DEFAULT_COMMAND_TIMEOUT_SECONDS = WORKFLOW_DEFAULTS.backlog.commandTimeoutSeconds;

/**
 * The `backlog:` section: `source` (default `markdown`) says which keys are meaningful. A key that belongs to
 * the other source is an error that says so, never an override that silently wins.
 */
function parseBacklog(raw: Obj, name: string): Backlog {
  const where = `${name}.backlog`;
  const obj = asObject(raw["backlog"] ?? {}, where);
  const source = oneOf(obj, "source", where, ["markdown", "command"], WORKFLOW_DEFAULTS.backlog.source);
  const otherSource = source === "markdown" ? "command" : "markdown";
  const stray = BACKLOG_KEYS[otherSource].find((key) => key in obj);
  if (stray !== undefined) {
    throw new Error(`${where}: "${stray}" belongs to source "${otherSource}" but source is "${source}"; set source: ${otherSource}, or remove "${stray}"`);
  }
  onlyKeys(obj, ["source", ...BACKLOG_KEYS[source]], where);
  if (source === "markdown") {
    return {
      source,
      file: text(obj, "file", where, WORKFLOW_DEFAULTS.backlog.file),
      marker: text(obj, "marker", where, WORKFLOW_DEFAULTS.backlog.marker),
    };
  }
  return { source, command: requiredCommand(obj, where), timeoutMs: positiveSeconds(obj, where) * 1000 };
}

function requiredCommand(obj: Obj, where: string): string | string[] {
  const command = obj["command"];
  if (typeof command === "string" && command !== "") return command;
  if (Array.isArray(command) && command.length > 0 && command.every((word) => typeof word === "string")) return command as string[];
  return fail(`${where}.command`, "a shell text or a non-empty argument list", command);
}

const DEFAULT_MEMORY_STALL_PCT = WORKFLOW_DEFAULTS.preflight.memoryStallPct;

/** `preflight.max_load`: 1-minute load ceiling; null uses CPU core count, 0 disables load check while keeping memory/disk checks active. */
function maxLoadLimit(preflight: Obj, where: string): number | null {
  const raw = preflight["max_load"];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return fail(`${where}.max_load`, "null or a number 0 or above", raw);
  }
  return raw;
}

/** `preflight.queue`: optional daemonless host-wide admission slot cap, priority rank, and starvation cap. */
function parseHostQueue(preflight: Obj, where: string): HostQueueConfig | null {
  const raw = preflight["queue"];
  if (raw === undefined) return null;
  const at = `${where}.queue`;
  const obj = asObject(raw, at);
  onlyKeys(obj, ["dir", "slots", "priority", "max_wait_minutes"], at);
  const slots = number(obj, "slots", at, WORKFLOW_DEFAULTS.preflight.queue.slots);
  if (!Number.isInteger(slots) || slots < 0) return fail(`${at}.slots`, "an integer 0 or above", slots);
  const priority = number(obj, "priority", at, WORKFLOW_DEFAULTS.preflight.queue.priority);
  if (!Number.isInteger(priority)) return fail(`${at}.priority`, "an integer", priority);
  const maxWaitMinutes = number(obj, "max_wait_minutes", at, WORKFLOW_DEFAULTS.preflight.queue.maxWaitMinutes);
  if (maxWaitMinutes < 0) return fail(`${at}.max_wait_minutes`, "a number 0 or above", maxWaitMinutes);
  const rawDir = optionalText(obj, "dir", at);
  const dir = rawDir === null ? defaultHostQueueDir() : rawDir === "~" || rawDir.startsWith("~/") ? join(homedir(), rawDir.slice(2)) : rawDir;
  if (slots === 0) return null;
  return { dir, slots, priority, maxWaitMinutes };
}

/** `preflight.memory_stall_pct`: a share of the last minute, 0 to 100. */
function stallLimit(preflight: Obj, where: string): number {
  const pct = number(preflight, "memory_stall_pct", where, DEFAULT_MEMORY_STALL_PCT);
  return pct >= 0 && pct <= 100 ? pct : fail(`${where}.memory_stall_pct`, "a number from 0 to 100", pct);
}

/** `preflight.min_free_gb` (disk) and `min_available_gb` (memory): a floor in GiB before starting a session; 0 disables the check. */
function gibFloor(preflight: Obj, key: string, where: string, fallback: number): number {
  const gb = number(preflight, key, where, fallback);
  return gb >= 0 ? gb : fail(`${where}.${key}`, "a number 0 or above", gb);
}

function positiveSeconds(obj: Obj, where: string): number {
  const seconds = number(obj, "timeout_seconds", where, DEFAULT_COMMAND_TIMEOUT_SECONDS);
  return seconds > 0 ? seconds : fail(`${where}.timeout_seconds`, "a number above 0", seconds);
}

function harnessName(value: unknown, where: string): string | null {
  if (value === null) return null;
  if (typeof value === "string" && AGENT_NAMES.includes(value)) return value;
  return fail(where, `one of ${AGENT_NAMES.join(", ")}`, value);
}

function harnessTable(raw: Obj, name: string): Record<string, HarnessSettings> {
  const table = asObject(raw["harnesses"] ?? {}, `${name}.harnesses`);
  const settings: Record<string, HarnessSettings> = {};
  for (const [harness, entry] of Object.entries(table)) {
    const where = `${name}.harnesses.${harness}`;
    if (!AGENT_NAMES.includes(harness)) fail(where, `a known harness (${AGENT_NAMES.join(", ")})`, harness);
    const obj = asObject(entry ?? {}, where);
    onlyKeys(obj, ["model", "effort", "command", "modes"], where);
    settings[harness] = { model: optionalText(obj, "model", where), effort: optionalText(obj, "effort", where), command: optionalText(obj, "command", where) };
  }
  return settings;
}

/**
 * The mode an approved plan runs in on `harness`: the workflow's `modes.execute`, else the harness's own, with
 * `own` saying which, so that what a session runs and what `autopilot validate` prints are decided in one place.
 *
 * @example
 * executeModeOf(workflow, "devin"); // => { mode: "bypass", own: true } when the workflow sets none
 */
export function executeModeOf(workflow: Workflow, harness: string): { mode: string; own: boolean } {
  const set = workflow.executeModes[harness];
  if (set !== undefined) return { mode: set, own: false };
  return { mode: profileFor(harness).bypassMode, own: true };
}

/** `harnesses.<name>.modes.execute`: the harness's own name for the mode an approved plan runs in. */
function executeModes(raw: Obj, name: string): Record<string, string> {
  const table = asObject(raw["harnesses"] ?? {}, `${name}.harnesses`);
  const modes: Record<string, string> = {};
  for (const [harness, entry] of Object.entries(table)) {
    const where = `${name}.harnesses.${harness}.modes`;
    const obj = asObject(asObject(entry ?? {}, `${name}.harnesses.${harness}`)["modes"] ?? {}, where);
    onlyKeys(obj, ["execute"], where);
    const execute = optionalText(obj, "execute", where);
    if (execute !== null) modes[harness] = execute;
  }
  return modes;
}

const MINUTES = 60_000;

/**
 * The `limits.fallback:` section: the choices a long limit rotates through, in priority order. A wait
 * under `min_wait_minutes` is slept off inside the session instead (it keeps its context, and a yield
 * abandons it); a limit with no reset time is re-probed after `retry_after_minutes`. Each chain entry
 * names a harness and may name a model and effort; ones it does not name resolve through `harnesses:`,
 * the same places `autopilot use` resolves them.
 */
function parseFallback(limits: Obj, harnesses: Record<string, HarnessSettings>, name: string): FallbackChain | null {
  const where = `${name}.limits.fallback`;
  if (limits["fallback"] === undefined) return null;
  const obj = asObject(limits["fallback"], where);
  onlyKeys(obj, ["min_wait_minutes", "retry_after_minutes", "chain"], where);
  const chain = list(obj, "chain", where).map((entry, at) =>
    chainElement(entry, harnesses, `${where}.chain[${at}]`));
  if (chain.length < 2) fail(`${where}.chain`, "at least two choices to rotate between", chain);
  for (const [at, element] of chain.entries()) {
    if (chain.slice(at + 1).some((other) => sameChoice(other, element))) {
      fail(`${where}.chain[${at}]`, "a choice no later entry repeats", element);
    }
  }
  const minWait = minutes(obj, "min_wait_minutes", where, WORKFLOW_DEFAULTS.limits.fallback.minWaitMinutes);
  const retryAfter = minutes(obj, "retry_after_minutes", where, WORKFLOW_DEFAULTS.limits.fallback.retryAfterMinutes);
  return { minWaitMs: minWait * MINUTES, retryAfterMs: retryAfter * MINUTES, chain };
}

function minutes(obj: Obj, key: string, where: string, fallback: number): number {
  const value = number(obj, key, where, fallback);
  if (value < 0) return fail(`${where}.${key}`, "a number of minutes, 0 or more", value);
  return value;
}

function chainElement(entry: unknown, harnesses: Record<string, HarnessSettings>, where: string): AgentChoice {
  const obj = asObject(entry, where);
  onlyKeys(obj, ["harness", "model", "effort"], where);
  const agent = obj["harness"];
  if (typeof agent !== "string" || !AGENT_NAMES.includes(agent)) {
    return fail(`${where}.harness`, `one of ${AGENT_NAMES.join(", ")}`, agent);
  }
  const settings = harnesses[agent];
  return {
    agent,
    model: optionalText(obj, "model", where) ?? settings?.model ?? null,
    effort: optionalText(obj, "effort", where) ?? settings?.effort ?? null,
  };
}

function patternRules(preflight: Obj, key: "leftover" | "reap_ignore", name: string): LeftoverRule[] {
  return list(preflight, key, `${name}.preflight`).map((entry, at) => {
    const where = `${name}.preflight.${key}[${at}]`;
    const obj = asObject(entry, where);
    onlyKeys(obj, ["match", "also_match"], where);
    const also = obj["also_match"];
    return { match: regex(obj["match"], `${where}.match`), alsoMatch: also === undefined ? null : regex(also, `${where}.also_match`) };
  });
}

function wrapperRules(preflight: Obj, name: string): WrapperRule[] {
  return list(preflight, "wrappers", `${name}.preflight`).map((entry, at) => {
    const where = `${name}.preflight.wrappers[${at}]`;
    const obj = asObject(entry, where);
    onlyKeys(obj, ["program", "ignore_args", "hint"], where);
    return { program: text(obj, "program", where, ""), ignoreArgs: lines(obj, "ignore_args", where), hint: optionalText(obj, "hint", where) };
  });
}

function wakeEvents(raw: Obj, name: string): EventName[] {
  if (raw["wake"] === undefined) return defaultWakeEvents();
  return resolveWakeEvents(lines(raw, "wake", name), defaultWakeEvents(), `${name}.wake`);
}

function canonicalWakeModifiers(spec: Extract<ReturnType<typeof parseWakeEntries>, { kind: "modify" }>): string[] {
  return spec.modifiers.map((mod) => `${mod.op}${mod.event}`);
}

function mergeWake(base: unknown, child: unknown, baseName: string, childName: string): string[] | undefined {
  if (child === undefined) return base === undefined ? undefined : lines({ wake: base }, "wake", baseName);
  const childSpec = parseWakeEntries(lines({ wake: child }, "wake", childName), `${childName}.wake`);
  if (childSpec.kind === "replace") return childSpec.events;
  if (base === undefined) return canonicalWakeModifiers(childSpec);
  const baseSpec = parseWakeEntries(lines({ wake: base }, "wake", baseName), `${baseName}.wake`);
  if (baseSpec.kind === "replace") return applyWakeSpec(childSpec, baseSpec.events);
  return [...canonicalWakeModifiers(baseSpec), ...canonicalWakeModifiers(childSpec)];
}

/** A workflow file that was asked for and is not there, as opposed to one that is there and does not read. */
export class WorkflowMissingError extends Error {}

/**
 * The run directory a workflow file names, read from the YAML alone. The loop keeps its previous workflow
 * when an edit stops reading, so the operator commands that only need the directory (`stop`, `answer`,
 * `status`) must not fail on the same edit: a stop that needs a valid workflow is out of reach exactly when
 * the workflow was just broken. A file that is not YAML at all has no such answer and throws.
 *
 * @example
 * await runDirNameOf("autopilot.yaml"); // => "scripts/loop/.run", even when `on:` below it has a typo
 */
export async function runDirNameOf(path: string): Promise<string> {
  const raw = readYaml(await readFile(path, "utf8"), path);
  const name = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)["run_dir"] : undefined;
  if (name === undefined) return DEFAULT_RUN_DIR_NAME;
  if (typeof name !== "string") throw new Error(`${path}: run_dir must be text, got ${JSON.stringify(name)}`);
  return name;
}

function resolveRefPath(ref: string, fromFile: string): string {
  if (ref === "~" || ref.startsWith("~/")) return join(homedir(), ref.slice(2));
  return resolve(dirname(fromFile), ref);
}

function asLineList(value: unknown): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function asPlainObj(value: unknown): Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Obj) : {};
}

function mergeRecordOfObjects(base: unknown, child: unknown): Obj {
  const b = asPlainObj(base);
  const c = asPlainObj(child);
  const out: Obj = { ...b };
  for (const [key, val] of Object.entries(c)) {
    out[key] = typeof val === "object" && val !== null && !Array.isArray(val) && typeof b[key] === "object" && b[key] !== null && !Array.isArray(b[key])
      ? { ...(b[key] as Obj), ...(val as Obj) }
      : val;
  }
  return out;
}

function mergePreflight(base: unknown, child: unknown): Obj {
  const b = asPlainObj(base);
  const c = asPlainObj(child);
  const out: Obj = { ...b, ...c };
  if (b["queue"] !== undefined || c["queue"] !== undefined) {
    out["queue"] = { ...asPlainObj(b["queue"]), ...asPlainObj(c["queue"]) };
  }
  for (const key of ["leftover", "wrappers", "reap_ignore"]) {
    if (b[key] !== undefined || c[key] !== undefined) {
      out[key] = [...asLineList(b[key]), ...asLineList(c[key])];
    }
  }
  return out;
}

function mergeHandlers(base: unknown, child: unknown): Obj {
  const b = asPlainObj(base);
  const c = asPlainObj(child);
  const out: Obj = { ...b };
  for (const [event, entries] of Object.entries(c)) {
    // Child handlers come before base handlers so repo overrides win first-match decisions.
    out[event] = [...asLineList(entries), ...asLineList(b[event])];
  }
  return out;
}

function mergeFinish(base: unknown, child: unknown): Obj {
  const b = asPlainObj(base);
  const c = asPlainObj(child);
  const out: Obj = { ...b, ...c };
  if (b["checks"] !== undefined || c["checks"] !== undefined) {
    out["checks"] = [...asLineList(b["checks"]), ...asLineList(c["checks"])];
  }
  return out;
}

function mergeSession(base: unknown, child: unknown): Obj {
  const b = asPlainObj(base);
  const c = asPlainObj(child);
  const out: Obj = { ...b, ...c };
  if (b["guards"] !== undefined || c["guards"] !== undefined) {
    out["guards"] = [...asLineList(b["guards"]), ...asLineList(c["guards"])];
  }
  return out;
}

function mergeWorkflowObjects(base: Obj, child: Obj, baseName: string, childName: string): Obj {
  const merged: Obj = { ...base, ...child };
  delete merged["extends"];
  if (base["harnesses"] !== undefined || child["harnesses"] !== undefined) {
    merged["harnesses"] = mergeRecordOfObjects(base["harnesses"], child["harnesses"]);
  }
  if (base["env"] !== undefined || child["env"] !== undefined) {
    merged["env"] = { ...asPlainObj(base["env"]), ...asPlainObj(child["env"]) };
  }
  if (base["limits"] !== undefined || child["limits"] !== undefined) {
    merged["limits"] = { ...asPlainObj(base["limits"]), ...asPlainObj(child["limits"]) };
  }
  if (base["preflight"] !== undefined || child["preflight"] !== undefined) {
    merged["preflight"] = mergePreflight(base["preflight"], child["preflight"]);
  }
  if (base["rules"] !== undefined || child["rules"] !== undefined) {
    merged["rules"] = [...asLineList(base["rules"]), ...asLineList(child["rules"])];
  }
  if (base["rules_files"] !== undefined || child["rules_files"] !== undefined) {
    merged["rules_files"] = [...asLineList(base["rules_files"]), ...asLineList(child["rules_files"])];
  }
  if (base["on"] !== undefined || child["on"] !== undefined) {
    merged["on"] = mergeHandlers(base["on"], child["on"]);
  }
  if (base["finish"] !== undefined || child["finish"] !== undefined) {
    merged["finish"] = mergeFinish(base["finish"], child["finish"]);
  }
  if (base["session"] !== undefined || child["session"] !== undefined) {
    merged["session"] = mergeSession(base["session"], child["session"]);
  }
  if (base["answers"] !== undefined || child["answers"] !== undefined) {
    merged["answers"] = { ...asPlainObj(base["answers"]), ...asPlainObj(child["answers"]) };
  }
  const mergedWake = mergeWake(base["wake"], child["wake"], baseName, childName);
  if (mergedWake !== undefined) merged["wake"] = mergedWake;
  return merged;
}

async function readMergedRawWorkflow(filePath: string, trail: Set<string>): Promise<MergedWorkflow> {
  const abs = resolve(filePath);
  if (trail.has(abs)) {
    throw new Error(`${filePath}: extends cycle detected (${[...trail, abs].join(" -> ")})`);
  }
  trail.add(abs);
  const raw = asObject(readYaml(await readFile(abs, "utf8"), filePath) ?? {}, filePath);
  onlyKeys(raw, WORKFLOW_TOP_KEYS, filePath);
  checkedSchemaVersion(raw, filePath);
  if (raw["wake"] !== undefined) {
    parseWakeEntries(lines(raw, "wake", filePath), `${filePath}.wake`);
  }
  const bases = lines(raw, "extends", filePath);
  let acc: Obj = {};
  let accName = filePath;
  const extendedFrom: string[] = [];
  for (const ref of bases) {
    const basePath = resolveRefPath(ref, abs);
    let base: MergedWorkflow;
    try {
      base = await readMergedRawWorkflow(basePath, new Set(trail));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`${filePath}.extends: base workflow ${JSON.stringify(ref)} does not exist (${basePath})`);
      }
      throw error;
    }
    extendedFrom.push(...base.extendedFrom, ref);
    acc = mergeWorkflowObjects(acc, base.raw, accName, basePath);
    accName = basePath;
  }
  // Keep rules_files resolved relative to the file that declared them!
  const ownRulesFiles = lines(raw, "rules_files", filePath).map((ref) => resolveRefPath(ref, abs));
  const ownRaw: Obj = ownRulesFiles.length > 0 ? { ...raw, rules_files: ownRulesFiles } : raw;
  return {
    raw: bases.length === 0 ? ownRaw : mergeWorkflowObjects(acc, ownRaw, accName, filePath),
    extendedFrom,
  };
}

type MergedWorkflow = { raw: Obj; extendedFrom: string[] };

/** The repository's own file with its bases; without one, the defaults, unless the caller needs the file. */
async function readRepoWorkflow(path: string, required: boolean): Promise<MergedWorkflow> {
  try {
    return await readMergedRawWorkflow(path, new Set());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (required) throw new WorkflowMissingError(`workflow file ${path} does not exist; \`autopilot init\` writes a starter one`);
    return { raw: { version: WORKFLOW_SCHEMA_VERSION }, extendedFrom: [] };
  }
}

/** Puts the host policy underneath `repo`. A host rule the repository already states word for word is said once. */
async function withHostPolicy(repo: MergedWorkflow, path: string): Promise<MergedWorkflow> {
  const hostPath = hostPolicyPath();
  const host = await readHostPolicy(hostPath);
  if (host === null) return repo;
  parseWorkflowObject(host, hostPath); // so that a bad value names the host file, not the repository's
  const repoRules = new Set(asLineList(repo.raw["rules"]));
  const rules = asLineList(host["rules"]).filter((rule) => !repoRules.has(rule));
  return {
    raw: mergeWorkflowObjects({ ...host, rules }, repo.raw, hostPath, path),
    extendedFrom: [hostPath, ...repo.extendedFrom],
  };
}

/** Reads the file at `path` over its `extends:` bases and the host policy, loading `rules_files:` into `rules`. */
export async function loadWorkflow(path: string, required: boolean): Promise<Workflow> {
  const { raw, extendedFrom } = await withHostPolicy(await readRepoWorkflow(path, required), path);
  const workflow = parseWorkflowObject(raw, path, extendedFrom);
  workflow.rules = [...(await readRulesFiles(workflow.rulesFiles, path)), ...workflow.rules];
  return workflow;
}

async function readRulesFiles(files: string[], path: string): Promise<string[]> {
  const loaded: string[] = [];
  for (const file of files) {
    try {
      const content = (await readFile(resolveRefPath(file, path), "utf8")).trim();
      if (content !== "") loaded.push(content);
    } catch (error) {
      throw new Error(`${path}.rules_files: cannot read ${JSON.stringify(file)}: ${messageOf(error)}`);
    }
  }
  return loaded;
}
