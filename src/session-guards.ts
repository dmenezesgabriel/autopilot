import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { captureText, checkCommandDetailed, runCommand, type RunContext } from "./command-runner.ts";
import { messageOf } from "./error-message.ts";
import type { LoopEvent } from "./event-registry.ts";
import { readTextIfPresent } from "./optional-file.ts";
import { asObject, fail, list, number, onlyKeys, optionalText, text, type Obj } from "./shape.ts";
import { WORKFLOW_DEFAULTS } from "./workflow-defaults.ts";

/**
 * One crash-safe host or device guard around a session: optional `capture` reads a baseline before the
 * session opens (persisted in the run directory so even SIGKILL cannot lose it), `restore` resets external
 * state in `finally` (and at startup after a crash), and `verify` checks the final state (`exit 1` = drift).
 */
export type SessionGuard = {
  name: string;
  capture: string | string[] | null;
  restore: string | string[] | null;
  verify: string | string[] | null;
  timeoutMs: number;
  env?: Record<string, string>;
  cwd?: string;
};

export type SessionGuardPhase = "session_end" | "startup_recovery";

export type SessionGuardPorts = {
  capture(command: string | string[], timeoutMs: number, context: RunContext): Promise<string>;
  restore(command: string | string[], event: LoopEvent, timeoutMs: number, context: RunContext): Promise<void>;
  verify(command: string | string[], event: LoopEvent, timeoutMs: number, context: RunContext): Promise<string | null>;
  emit(event: LoopEvent): Promise<void>;
};

export type SessionGuardContext = {
  repoRoot: string;
  runDir: string;
  workflowEnv?: Record<string, string>;
};

const DEFAULT_GUARD_TIMEOUT_SECONDS = WORKFLOW_DEFAULTS.session.guardTimeoutSeconds;
const SNAPSHOT_FILE = "session-guards.json";

export const snapshotPathFor = (runDir: string): string => join(runDir, SNAPSHOT_FILE);

/** Parses `session:` in `autopilot.yaml`; every guard must declare at least `restore` or `verify`. */
export function parseSessionGuards(
  raw: unknown,
  where: string,
  parseEnv: (value: unknown, at: string) => Record<string, string>,
): SessionGuard[] {
  if (raw === undefined) return [];
  const obj = asObject(raw, where);
  onlyKeys(obj, ["guards"], where);
  return list(obj, "guards", where).map((entry, at) => parseGuard(entry, `${where}.guards[${at}]`, at, parseEnv));
}

function parseGuard(
  raw: unknown,
  where: string,
  at: number,
  parseEnv: (value: unknown, at: string) => Record<string, string>,
): SessionGuard {
  const obj = asObject(raw, where);
  onlyKeys(obj, ["name", "capture", "restore", "verify", "timeout_seconds", "env", "cwd"], where);
  const name = text(obj, "name", where, `guard#${at}`);
  const capture = optionalCommand(obj, "capture", where);
  const restore = optionalCommand(obj, "restore", where);
  const verify = optionalCommand(obj, "verify", where);
  if (restore === null && verify === null) {
    return fail(where, "at least one of restore or verify", obj);
  }
  const seconds = number(obj, "timeout_seconds", where, DEFAULT_GUARD_TIMEOUT_SECONDS);
  if (seconds <= 0) return fail(`${where}.timeout_seconds`, "a number above 0", seconds);
  const env = obj["env"] === undefined ? undefined : parseEnv(obj["env"], `${where}.env`);
  const cwd = optionalText(obj, "cwd", where) ?? undefined;
  return {
    name,
    capture,
    restore,
    verify,
    timeoutMs: seconds * 1000,
    ...(env === undefined ? {} : { env }),
    ...(cwd === undefined ? {} : { cwd }),
  };
}

function optionalCommand(obj: Obj, key: string, where: string): string | string[] | null {
  const value = obj[key];
  if (value === undefined) return null;
  if (typeof value === "string" && value !== "") return value;
  if (Array.isArray(value) && value.length > 0 && value.every((word) => typeof word === "string")) return value;
  return fail(`${where}.${key}`, "a shell text or a non-empty argument list", value);
}

type PersistedSnapshots = {
  version: 1;
  baselines: Record<string, string>;
};

/**
 * Captures every guard's pre-session baseline and persists it to `<runDir>/session-guards.json` before the
 * agent starts. Errors are journaled as `session_guard_error` without aborting the session.
 */
export async function captureSessionGuards(
  guards: readonly SessionGuard[],
  context: SessionGuardContext,
  ports: SessionGuardPorts = defaultSessionGuardPorts,
): Promise<Record<string, string>> {
  if (guards.length === 0) return {};
  const baselines: Record<string, string> = {};
  for (const guard of guards) {
    if (guard.capture === null) continue;
    try {
      baselines[guard.name] = await ports.capture(guard.capture, guard.timeoutMs, guardRunContext(guard, context));
    } catch (error) {
      await ports.emit({ type: "session_guard_error", guard: guard.name, phase: "capture", error: messageOf(error) });
    }
  }
  await writeSnapshots(snapshotPathFor(context.runDir), baselines);
  return baselines;
}

/**
 * Runs every guard's `restore` and `verify` in `finally` at session end, using the saved baselines, then
 * removes `<runDir>/session-guards.json`. Runs even after crashes, halts, limit yields, or SIGTERM.
 */
export async function teardownSessionGuards(
  guards: readonly SessionGuard[],
  context: SessionGuardContext,
  baselines: Readonly<Record<string, string>>,
  ports: SessionGuardPorts = defaultSessionGuardPorts,
  phase: SessionGuardPhase = "session_end",
): Promise<void> {
  if (guards.length === 0) return;
  for (const guard of guards) {
    const baseline = baselines[guard.name];
    const runCtx = guardRunContext(guard, context, baseline);
    if (guard.restore !== null) {
      try {
        await ports.restore(
          guard.restore,
          { type: "session_guard_restored", guard: guard.name, phase },
          guard.timeoutMs,
          runCtx,
        );
        await ports.emit({ type: "session_guard_restored", guard: guard.name, phase });
      } catch (error) {
        await ports.emit({ type: "session_guard_error", guard: guard.name, phase: "restore", error: messageOf(error) });
      }
    }
    if (guard.verify !== null) {
      try {
        const findings = await ports.verify(
          guard.verify,
          { type: "session_guard_drifted", guard: guard.name, phase },
          guard.timeoutMs,
          runCtx,
        );
        if (findings !== null) {
          await ports.emit({ type: "session_guard_drifted", guard: guard.name, phase, findings });
        }
      } catch (error) {
        await ports.emit({ type: "session_guard_error", guard: guard.name, phase: "verify", error: messageOf(error) });
      }
    }
  }
  await rm(snapshotPathFor(context.runDir), { force: true }).catch(() => undefined);
}

/**
 * If a previous loop died mid-session (SIGKILL or host reboot), `<runDir>/session-guards.json` still exists
 * with the crashed session's captured baselines. Restores and verifies them at startup, then clears the file.
 */
export async function recoverSessionGuards(
  guards: readonly SessionGuard[],
  context: SessionGuardContext,
  ports: SessionGuardPorts = defaultSessionGuardPorts,
): Promise<boolean> {
  if (guards.length === 0) return false;
  const saved = await readSnapshots(snapshotPathFor(context.runDir));
  if (saved === null) return false;
  await teardownSessionGuards(guards, context, saved, ports, "startup_recovery");
  return true;
}

function guardRunContext(guard: SessionGuard, context: SessionGuardContext, baseline?: string): RunContext {
  return {
    repoRoot: context.repoRoot,
    runDir: context.runDir,
    ...(guard.cwd === undefined ? {} : { cwd: guard.cwd }),
    env: {
      ...(context.workflowEnv ?? {}),
      ...(guard.env ?? {}),
      AUTOPILOT_GUARD_NAME: guard.name,
      ...(baseline === undefined ? {} : { AUTOPILOT_GUARD_BASELINE: baseline }),
    },
  };
}

async function writeSnapshots(path: string, baselines: Record<string, string>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.tmp.${process.pid}`;
  const payload: PersistedSnapshots = { version: 1, baselines };
  await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`);
  await rename(temp, path);
}

async function readSnapshots(path: string): Promise<Record<string, string> | null> {
  const raw = await readTextIfPresent(path);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedSnapshots>;
    return typeof parsed.baselines === "object" && parsed.baselines !== null ? parsed.baselines : {};
  } catch {
    return {};
  }
}

export const defaultSessionGuardPorts: SessionGuardPorts = {
  capture: (command, timeoutMs, context) => captureText(command, timeoutMs, context),
  restore: async (command, event, timeoutMs, context) => {
    await runCommand(command, event, timeoutMs, context);
  },
  verify: async (command, event, timeoutMs, context) => {
    const { findings } = await checkCommandDetailed(command, event, timeoutMs, context);
    return findings;
  },
  emit: async () => undefined,
};
