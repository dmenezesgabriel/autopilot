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
  zeroExitOf(await runForEvent(command, event, timeoutMs, context));
}

/** The exit when it is 0; any other ends in an error naming the program, its status and the end of its stderr. */
function zeroExitOf(exit: Exit): Exit {
  if (exit.code !== 0) throw new Error(failure(exit.program, exit.code, exit.signal, exit.stderr));
  return exit;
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

/** Runs the command with the event on its stdin and in its environment, and resolves with how it ended. */
function runForEvent(command: string | string[], event: LoopEvent, timeoutMs: number, context: RunContext): Promise<Exit> {
  const json = JSON.stringify(event);
  const env = { AUTOPILOT_EVENT: json, AUTOPILOT_EVENT_TYPE: event.type, AUTOPILOT_REPO: context.repoRoot, AUTOPILOT_RUN_DIR: context.runDir };
  return runToExit(command, { cwd: context.repoRoot, env, stdin: json }, timeoutMs);
}

/** Where a command runs, what it gets beside the loop's own environment, and what it reads on stdin (none: an empty stdin). */
type Launch = { cwd: string; env?: Record<string, string>; stdin?: string };

/** A list runs without a shell; a string runs under `sh -c`. */
function argvOf(command: string | string[]): [string, string[]] {
  if (typeof command === "string") return ["sh", ["-c", command]];
  const [program, ...args] = command;
  if (program === undefined) throw new Error(`a command needs a program to run, got ${JSON.stringify(command)}`);
  return [program, args];
}

/**
 * Spawns the command in a process group of its own and resolves with how it ended; rejects on a spawn
 * failure or the timeout, which kills the whole group.
 */
function runToExit(command: string | string[], launch: Launch, timeoutMs: number): Promise<Exit> {
  const [program, args] = argvOf(command);
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: launch.cwd,
      env: { ...process.env, ...launch.env },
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
    child.on("close", (code, signal) => settle(() => (timedOut ? reject(new Error(timedOutMessage(program, timeoutMs))) : resolve({ program, code, signal, stdout, stderr }))));
    // A command that never reads its stdin closes the pipe early; that is its choice, not a failure.
    child.stdin.on("error", () => undefined);
    child.stdin.end(launch.stdin ?? "");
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
export async function captureFirstLine(command: string | string[], repoRoot: string, timeoutMs: number): Promise<string | null> {
  const exit = zeroExitOf(await runToExit(command, { cwd: repoRoot }, timeoutMs));
  const first = textOf(exit.stdout).split("\n")[0]?.trim() ?? "";
  return first === "" ? null : first;
}
