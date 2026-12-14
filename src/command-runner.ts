import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import type { LoopEvent } from "./event-registry.ts";
import { SCRATCH_ENV_VAR, scratchDirFor } from "./session-scratch.ts";

export type RunContext = {
  repoRoot: string;
  runDir: string;
  /** Optional working directory override (absolute, or relative to repoRoot). */
  cwd?: string;
  /** Extra environment variables merged over process.env before AUTOPILOT_* variables. */
  env?: Record<string, string>;
  /** Grace window between SIGTERM and SIGKILL on timeout (default: min(5000, max(250, timeoutMs))). */
  killGraceMs?: number;
  /** Grace window after child exit before closing leaked stdio FDs (default: min(5000, max(500, timeoutMs))). */
  fdGraceMs?: number;
};

/** Structured env and output key-value mutations written by a hook via `AUTOPILOT_ENV` / `AUTOPILOT_OUTPUT`. */
export type CommandSideEffects = {
  env: Record<string, string>;
  outputs: Record<string, string>;
};

const MAX_CAPTURE_BYTES = 64 * 1024;
const MAX_HEAD_BYTES = 4 * 1024;
const FINDINGS_CHARS = 2_000;
const BLOCKED_ENV_KEYS = new Set(["NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES"]);

/** Bounded tail buffer keeping at most `maxBytes` of the end of a stream in O(maxBytes) RAM. */
class TailBuffer {
  private buf: Buffer = Buffer.alloc(0);

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): void {
    if (chunk.length >= this.maxBytes) {
      this.buf = chunk.subarray(chunk.length - this.maxBytes);
      return;
    }
    const combined = Buffer.concat([this.buf, chunk]);
    this.buf = combined.length > this.maxBytes ? combined.subarray(combined.length - this.maxBytes) : combined;
  }

  toString(): string {
    return this.buf.toString("utf8");
  }
}

/**
 * Parses `AUTOPILOT_ENV` / `AUTOPILOT_OUTPUT` file-command content: `KEY=VALUE` lines and multiline
 * `KEY<<DELIM\n...\nDELIM` heredocs. When `blockDangerous` is true, drops loader/runtime injection keys.
 */
export function parseFileCommands(text: string, blockDangerous = false): Record<string, string> {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const values: Record<string, string> = {};
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim() === "") continue;
    const heredoc = /^([A-Za-z_][A-Za-z0-9_]*)<<(.+)$/.exec(line);
    if (heredoc !== null) {
      const key = heredoc[1] ?? "";
      const delim = heredoc[2] ?? "";
      const body: string[] = [];
      let closed = false;
      while (++i < lines.length) {
        if (lines[i] === delim) {
          closed = true;
          break;
        }
        body.push(lines[i] ?? "");
      }
      if (!closed) throw new Error(`unterminated heredoc for ${key} (missing ${delim})`);
      if (!(blockDangerous && BLOCKED_ENV_KEYS.has(key))) values[key] = body.join("\n");
      continue;
    }
    const eq = line.indexOf("=");
    if (eq > 0) {
      const key = line.slice(0, eq).trim();
      if (key === "") continue;
      if (!(blockDangerous && BLOCKED_ENV_KEYS.has(key))) values[key] = line.slice(eq + 1);
    }
  }
  return values;
}

/** Sends a signal to the command's whole process group, falling back to the direct child when no group exists. */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already exited
    }
  }
}

/** Best-effort Linux OOM score bump so runaway hook/build subprocesses are killed before the supervisor loop. */
function lowerOomPriority(pid: number | undefined): void {
  if (process.platform !== "linux" || pid === undefined) return;
  void writeFile(`/proc/${pid}/oom_score_adj`, "500").catch(() => undefined);
}

/** What a command's refusal says when its limit ended it, instead of the bare signal. */
function timedOutMessage(program: string, timeoutMs: number): string {
  return `${program} timed out after ${timeoutMs / 1000}s and was killed`;
}

/** How an event's command ended, once it ran to an exit of its own. */
type Exit = {
  program: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  stdoutHead: string;
  stdoutTail: string;
  stderrTail: string;
};

/**
 * Runs a workflow's command for an event in the repository. A list is run without a shell; a string runs
 * under `sh -c`. The event is on stdin and in AUTOPILOT_EVENT as JSON, with AUTOPILOT_EVENT_TYPE,
 * AUTOPILOT_REPO, AUTOPILOT_RUN_DIR, AUTOPILOT_ENV, and AUTOPILOT_OUTPUT beside it.
 * Rejects on a non-zero exit, a spawn failure or the timeout; returns any `AUTOPILOT_ENV` / `AUTOPILOT_OUTPUT` writes.
 */
export async function runCommand(
  command: string | string[],
  event: LoopEvent,
  timeoutMs: number,
  context: RunContext,
): Promise<CommandSideEffects> {
  const { exit, sideEffects } = await runForEvent(command, event, timeoutMs, context);
  zeroExitOf(exit);
  return sideEffects;
}

/** The exit when it is 0; any other ends in an error naming the program, its status and the end of its stderr. */
function zeroExitOf(exit: Exit): Exit {
  if (exit.code !== 0) throw new Error(failure(exit.program, exit.code, exit.signal, exit.stderrTail));
  return exit;
}

/**
 * Runs a check for an event, as `runCommand` runs a command, and reads its exit the way grep's is read:
 * 0 passes (null), 1 has findings (the end of what it printed, trimmed), anything else means the check
 * itself broke and rejects, like a missing program or the timeout. A check exits 1 for findings only.
 *
 * @example await checkCommand(["./review.sh", "abc123"], event, 1_800_000, context) // "2 unmet: see reviews/abc123.md"
 */
export async function checkCommand(
  command: string | string[],
  event: LoopEvent,
  timeoutMs: number,
  context: RunContext,
): Promise<string | null> {
  const { findings } = await checkCommandDetailed(command, event, timeoutMs, context);
  return findings;
}

/** Like {@link checkCommand}, also returning any `AUTOPILOT_ENV` / `AUTOPILOT_OUTPUT` side effects written by the check. */
export async function checkCommandDetailed(
  command: string | string[],
  event: LoopEvent,
  timeoutMs: number,
  context: RunContext,
): Promise<{ findings: string | null; sideEffects: CommandSideEffects }> {
  const { exit, sideEffects } = await runForEvent(command, event, timeoutMs, context);
  if (exit.code === 0) return { findings: null, sideEffects };
  if (exit.code !== 1) throw new Error(failure(exit.program, exit.code, exit.signal, exit.stderrTail));
  const findings = exit.stdoutTail.trim().slice(-FINDINGS_CHARS);
  return {
    findings: findings === "" ? "the check exited 1 and printed nothing" : findings,
    sideEffects,
  };
}

/** Runs the command with the event on its stdin and in its environment, plus per-step file-command paths. */
async function runForEvent(
  command: string | string[],
  event: LoopEvent,
  timeoutMs: number,
  context: RunContext,
): Promise<{ exit: Exit; sideEffects: CommandSideEffects }> {
  const json = JSON.stringify(event);
  const fcDir = await mkdtemp(join(tmpdir(), "autopilot-fc-"));
  const envFile = join(fcDir, "env");
  const outputFile = join(fcDir, "output");
  await Promise.all([writeFile(envFile, ""), writeFile(outputFile, "")]);

  const env: Record<string, string> = {
    ...(context.env ?? {}),
    AUTOPILOT_EVENT: json,
    AUTOPILOT_EVENT_TYPE: event.type,
    AUTOPILOT_REPO: context.repoRoot,
    AUTOPILOT_RUN_DIR: context.runDir,
    [SCRATCH_ENV_VAR]: scratchDirFor(context.runDir),
    AUTOPILOT_ENV: envFile,
    AUTOPILOT_OUTPUT: outputFile,
    ...(typeof event["head"] === "string" ? { AUTOPILOT_HEAD: event["head"] } : {}),
    ...(typeof event["row"] === "string" ? { AUTOPILOT_ROW: event["row"] } : {}),
  };
  const cwd = context.cwd === undefined ? context.repoRoot : resolvePath(context.repoRoot, context.cwd);
  try {
    const exit = await runToExit(
      command,
      {
        cwd,
        env,
        stdin: json,
        ...(context.killGraceMs === undefined ? {} : { killGraceMs: context.killGraceMs }),
        ...(context.fdGraceMs === undefined ? {} : { fdGraceMs: context.fdGraceMs }),
      },
      timeoutMs,
    );
    const [rawEnv, rawOut] = await Promise.all([
      readFile(envFile, "utf8").catch(() => ""),
      readFile(outputFile, "utf8").catch(() => ""),
    ]);
    return {
      exit,
      sideEffects: {
        env: parseFileCommands(rawEnv, true),
        outputs: parseFileCommands(rawOut, false),
      },
    };
  } finally {
    await rm(fcDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Where a command runs, what it gets beside the loop's own environment, and what it reads on stdin (none: an empty stdin). */
type Launch = {
  cwd: string;
  env?: Record<string, string>;
  stdin?: string;
  killGraceMs?: number;
  fdGraceMs?: number;
};

/** A list runs without a shell; a string runs under `sh -c`. */
function argvOf(command: string | string[]): [string, string[]] {
  if (typeof command === "string") return ["sh", ["-c", command]];
  const [program, ...args] = command;
  if (program === undefined) throw new Error(`a command needs a program to run, got ${JSON.stringify(command)}`);
  return [program, args];
}

/**
 * Spawns the command in a process group of its own and resolves with how it ended.
 * - Timeout escalates SIGTERM -> grace -> SIGKILL to the whole process group so cleanup traps can run.
 * - If the child exits while a background descendant keeps stdout/stderr open, closes pipes after `fdGraceMs`.
 * - Stdout/stderr retention is bounded to 64 KiB tail (+ 4 KiB head for `captureFirstLine`).
 */
function runToExit(command: string | string[], launch: Launch, timeoutMs: number): Promise<Exit> {
  const [program, args] = argvOf(command);
  const killGraceMs = launch.killGraceMs ?? Math.min(5_000, Math.max(250, timeoutMs));
  const fdGraceMs = launch.fdGraceMs ?? Math.min(5_000, Math.max(500, timeoutMs));

  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: launch.cwd,
      env: { ...process.env, ...launch.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    lowerOomPriority(child.pid);

    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | null = null;
    let fdTimer: NodeJS.Timeout | null = null;

    let stdoutHead = "";
    const stdoutTail = new TailBuffer(MAX_CAPTURE_BYTES);
    const stderrTail = new TailBuffer(MAX_CAPTURE_BYTES);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutHead.length < MAX_HEAD_BYTES) {
        stdoutHead += chunk.subarray(0, MAX_HEAD_BYTES - stdoutHead.length).toString("utf8");
      }
      stdoutTail.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => stderrTail.push(chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup(child, "SIGTERM");
      killTimer = setTimeout(() => signalGroup(child, "SIGKILL"), killGraceMs);
    }, timeoutMs);

    const settle = (done: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer !== null) clearTimeout(killTimer);
      if (fdTimer !== null) clearTimeout(fdTimer);
      done();
    };

    const finishWith = (code: number | null, signal: NodeJS.Signals | null): void => {
      settle(() => {
        if (timedOut) {
          reject(new Error(timedOutMessage(program, timeoutMs)));
          return;
        }
        resolve({
          program,
          code,
          signal,
          stdoutHead,
          stdoutTail: stdoutTail.toString(),
          stderrTail: stderrTail.toString(),
        });
      });
    };

    child.on("error", (error) => settle(() => reject(new Error(`could not start ${program}: ${error.message}`))));
    child.on("exit", (code, signal) => {
      // Leaked-FD safeguard: if a detached child inherited stdout/stderr, unblock after fdGraceMs instead of hanging.
      fdTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finishWith(code, signal);
      }, fdGraceMs);
    });
    child.on("close", (code, signal) => finishWith(code, signal));

    // A command that never reads its stdin closes the pipe early; that is its choice, not a failure.
    child.stdin.on("error", () => undefined);
    child.stdin.end(launch.stdin ?? "");
  });
}

function failure(program: string, code: number | null, signal: NodeJS.Signals | null, stderrTail: string): string {
  const how = signal === null ? `exit ${String(code)}` : `signal ${signal}`;
  const tail = stderrTail.trim().slice(-200);
  return `${program} ended with ${how}${tail === "" ? "" : `: ${tail}`}`;
}

/**
 * Runs a command in the repository and returns the first line it printed, trimmed; empty output is null.
 * This is how a repository whose work is not a markdown table says which row is next. A failing command
 * is an error naming its status, never an empty answer: reading a broken command as "no work left"
 * would end the loop quietly.
 */
export async function captureFirstLine(command: string | string[], repoRoot: string, timeoutMs: number): Promise<string | null> {
  const exit = zeroExitOf(await runToExit(command, { cwd: repoRoot }, timeoutMs));
  const first = exit.stdoutHead.split("\n")[0]?.trim() ?? "";
  return first === "" ? null : first;
}

/**
 * Runs a command in the repository and returns its bounded stdout tail trimmed, rejecting on any non-zero
 * exit, spawn failure, or timeout. Used by session guards to capture a pre-session baseline snapshot.
 */
export async function captureText(
  command: string | string[],
  timeoutMs: number,
  context: RunContext,
): Promise<string> {
  const cwd = context.cwd === undefined ? context.repoRoot : resolvePath(context.repoRoot, context.cwd);
  const env: Record<string, string> = {
    ...(context.env ?? {}),
    AUTOPILOT_REPO: context.repoRoot,
    AUTOPILOT_RUN_DIR: context.runDir,
  };
  const exit = zeroExitOf(
    await runToExit(
      command,
      {
        cwd,
        env,
        ...(context.killGraceMs === undefined ? {} : { killGraceMs: context.killGraceMs }),
        ...(context.fdGraceMs === undefined ? {} : { fdGraceMs: context.fdGraceMs }),
      },
      timeoutMs,
    ),
  );
  return exit.stdoutTail.trim();
}
