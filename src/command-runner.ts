import type { LoopEvent } from "./event-registry.ts";
import { spawn, type ChildProcess } from "node:child_process";

export type RunContext = { repoRoot: string; runDir: string };

/**
 * Ends a command and everything it started. A shell's children share its process group, and killing only
 * the shell leaves them running with the output pipe open, so a timeout would not take effect until they
 * finished on their own (measured: a 300 ms limit on `sh -c 'sleep 5'` returned after 5 s).
 */
function killGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/** What a command's refusal says when its limit ended it, instead of the bare signal. */
function timedOutMessage(program: string, timeoutMs: number): string {
  return `${program} timed out after ${timeoutMs / 1000}s and was killed`;
}

/** How an event's command ended, once it ran to an exit of its own. */
type Exit = { program: string; code: number | null; signal: NodeJS.Signals | null; stdout: Buffer[]; stderr: Buffer[] };

/**
 * Runs a workflow's command for an event in the repository. A list is run without a shell; a string runs
 * under `sh -c`. The event is on stdin and in AUTOPILOT_EVENT as JSON, with AUTOPILOT_EVENT_TYPE,
 * AUTOPILOT_REPO and AUTOPILOT_RUN_DIR beside it. Rejects on a non-zero exit, a spawn failure or the timeout.
 */
export async function runCommand(command: string | string[], event: LoopEvent, timeoutMs: number, context: RunContext): Promise<void> {
  const exit = await runForEvent(command, event, timeoutMs, context);
  if (exit.code !== 0) throw new Error(failure(exit.program, exit.code, exit.signal, exit.stderr));
}

/** The most of a check's findings the journal keeps: their end, where a report's summary and path go. */
const FINDINGS_CHARS = 2_000;

/**
 * Runs a check for an event, as `runCommand` runs a command, and reads its exit the way grep's is read:
 * 0 passes (null), 1 has findings (the end of what it printed, trimmed), anything else means the check
 * itself broke and rejects, like a missing program or the timeout. A check exits 1 for findings only.
 *
 * @example await checkCommand(["./review.sh", "abc123"], event, 1_800_000, context) // "2 unmet: see reviews/abc123.md"
 */
export async function checkCommand(command: string | string[], event: LoopEvent, timeoutMs: number, context: RunContext): Promise<string | null> {
  const exit = await runForEvent(command, event, timeoutMs, context);
  if (exit.code === 0) return null;
  if (exit.code !== 1) throw new Error(failure(exit.program, exit.code, exit.signal, exit.stderr));
  const findings = textOf(exit.stdout).trim().slice(-FINDINGS_CHARS);
  return findings === "" ? "the check exited 1 and printed nothing" : findings;
}

/** Spawns the command with the event and resolves with how it ended; rejects on a spawn failure or the timeout. */
function runForEvent(command: string | string[], event: LoopEvent, timeoutMs: number, context: RunContext): Promise<Exit> {
  const json = JSON.stringify(event);
  const [program, ...args] = typeof command === "string" ? ["sh", "-c", command] : command;
  return new Promise((resolve, reject) => {
    const child = spawn(program as string, args, {
      cwd: context.repoRoot,
      env: { ...process.env, AUTOPILOT_EVENT: json, AUTOPILOT_EVENT_TYPE: event.type, AUTOPILOT_REPO: context.repoRoot, AUTOPILOT_RUN_DIR: context.runDir },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    let timedOut = false;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, timeoutMs);
    child.on("error", (error) => settle(() => reject(new Error(`could not start ${program}: ${error.message}`))));
    child.on("close", (code, signal) => settle(() => (timedOut ? reject(new Error(timedOutMessage(program as string, timeoutMs))) : resolve({ program: program as string, code, signal, stdout, stderr }))));
    child.stdin.on("error", () => undefined);
    child.stdin.end(json);
    function settle(done: () => void): void {
      clearTimeout(timer);
      done();
    }
  });
}

/** What a command printed on one stream, as text. */
function textOf(chunks: Buffer[]): string {
  return Buffer.concat(chunks).toString("utf8");
}

function failure(program: string, code: number | null, signal: NodeJS.Signals | null, stderr: Buffer[]): string {
  const how = signal === null ? `exit ${String(code)}` : `signal ${signal}`;
  const tail = textOf(stderr).trim().slice(-200);
  return `${program} ended with ${how}${tail === "" ? "" : `: ${tail}`}`;
}

/**
 * Runs a command in the repository and returns the first line it printed, trimmed; empty output is null.
 * This is how a repository whose work is not a markdown table says which row is next. A failing command
 * is an error naming its status, never an empty answer: reading a broken command as "no work left"
 * would end the loop quietly.
 */
export function captureFirstLine(command: string | string[], repoRoot: string, timeoutMs: number): Promise<string | null> {
  const [program, ...args] = typeof command === "string" ? ["sh", "-c", command] : command;
  return new Promise((resolve, reject) => {
    const child = spawn(program as string, args, { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let timedOut = false;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
    }, timeoutMs);
    child.on("error", (error) => (clearTimeout(timer), reject(new Error(`could not start ${program}: ${error.message}`))));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(timedOutMessage(program as string, timeoutMs)));
      if (code !== 0) return reject(new Error(failure(program as string, code, signal, err)));
      const first = textOf(out).split("\n")[0]?.trim() ?? "";
      resolve(first === "" ? null : first);
    });
  });
}
