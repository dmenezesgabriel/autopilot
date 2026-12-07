import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { appendFile } from "node:fs/promises";
import { PRIVATE_FILE_MODE } from "./private-dir.ts";
import { createInterface } from "node:readline";
import type { LineChannel } from "./json-rpc.ts";

export type SpawnedAgent = {
  channel: LineChannel;
  /** The agent process's pid; undefined when spawn failed before a process existed. */
  pid: number | undefined;
  /** The spawn error (e.g. ENOENT) if the child could not be started, else null. */
  spawnError(): Error | null;
  stop(): Promise<void>;
};

const KILL_AFTER_MS = 10_000;

/**
 * Starts an ACP agent in the repo and exposes its stdio as a
 * {@link LineChannel}. Every line in either direction is appended to the
 * transcript, the record to read in the morning when an iteration went
 * somewhere unexpected.
 *
 * @example
 * const spawned = spawnAcpAgent("/repo", "/repo/.run/acp.jsonl", "claude-agent-acp", [], { SOME_VAR: "1" });
 */
export function spawnAcpAgent(
  cwd: string,
  transcriptPath: string,
  command: string,
  args: readonly string[],
  launchEnv: Readonly<Record<string, string>> = {},
): SpawnedAgent {
  // The installed agent is resolved from PATH on purpose (or named by the
  // caller when the shell has no nvm): the loop must run whichever version is
  // installed, as the manual workflow does.
  const child = spawn(command, [...args], {
    cwd,
    env: { ...process.env, ...launchEnv },
    stdio: ["pipe", "pipe", "ignore"],
  });
  let spawnErr: Error | null = null;
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    child.once("error", (error) => {
      spawnErr = error;
      resolve();
    });
  });
  child.stdin.on("error", () => undefined);
  const channel = recordedChannel(child, closed, transcriptRecorder(transcriptPath));
  return { channel, pid: child.pid, spawnError: () => spawnErr, stop: () => stopChild(child, closed) };
}

type Direction = "in" | "out";

/** Appends each line, with its direction and time, to the transcript; a lost transcript line never stops the agent. */
function transcriptRecorder(transcriptPath: string): (dir: Direction, line: string) => void {
  return (dir, line) => {
    void appendFile(
      transcriptPath,
      `${JSON.stringify({ at: Date.now(), dir, line })}\n`,
      { mode: PRIVATE_FILE_MODE },
    );
  };
}

/** The child's stdio as a line channel, every line recorded on its way through. */
function recordedChannel(
  child: ChildProcessByStdio<Writable, Readable, null>,
  closed: Promise<void>,
  record: (dir: Direction, line: string) => void,
): LineChannel {
  return {
    send: (line) => {
      record("out", line);
      child.stdin.write(`${line}\n`);
    },
    onLine: (listener) => {
      createInterface({ input: child.stdout }).on("line", (line) => {
        record("in", line);
        listener(line);
      });
    },
    onClose: (listener) => {
      void closed.then(listener);
    },
  };
}

async function stopChild(
  child: ReturnType<typeof spawn>,
  closed: Promise<void>,
): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), KILL_AFTER_MS);
  await closed;
  clearTimeout(timer);
}
