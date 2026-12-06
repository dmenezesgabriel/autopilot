import { parseChoiceFile, type ChoiceOverride } from "./agent-choice.ts";
import { parseRotationFile, type RotationState } from "./rotation.ts";
import type { JournalEvent } from "./journal-summary.ts";
import type { Answer } from "./mailbox.ts";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { readTextIfPresent } from "./optional-file.ts";
import { ensurePrivateDir } from "./private-dir.ts";
import { join } from "node:path";

/**
 * Outside scripts/: the doc-citations gate reads every file under it, and a run directory holds
 * journals, answer files, a pid and a STOP marker, none of which carry prose.
 */
export const DEFAULT_RUN_DIR = ".autopilot-run";

/** Recorded in `PAUSE` while the operator holds the loop between iterations or freezes ask timeouts. */
export type PauseState = { reason: string | null; at: string };

/** Recorded in `steer.json` when the operator redirects a running turn mid-flight. */
export type SteerMessage = { text: string; why?: string; at: string };

/** The files the loop and `ctl` share, all under one directory that git ignores. */
export class RunDir {
  constructor(readonly path: string) {}

  async writeAnswer(id: string, answer: Answer, why?: string): Promise<void> {
    await ensurePrivateDir(join(this.path, "answers"));
    await writeFile(
      join(this.path, "answers", `${id}.json`),
      JSON.stringify({ answer, why }),
    );
  }

  /** Every event the loop journaled, oldest first; a line that is not JSON is skipped. */
  async readEvents(): Promise<JournalEvent[]> {
    const text = (await readTextIfPresent(join(this.path, "events.jsonl"))) ?? "";
    return text.split("\n").flatMap(parseEventLine);
  }

  /**
   * Records which agent, model and effort the next session uses. Written whole to a temporary file and
   * renamed, so the loop, which reads it between iterations, never sees half of it.
   */
  async writeChoice(choice: ChoiceOverride): Promise<void> {
    await ensurePrivateDir(this.path);
    const temporary = join(this.path, "choice.json.tmp");
    await writeFile(temporary, JSON.stringify(choice));
    await rename(temporary, this.choicePath());
  }

  /** The recorded choice, null before any was written; a file that is not a choice is refused with its path. */
  async readChoice(): Promise<ChoiceOverride | null> {
    const text = await readTextIfPresent(this.choicePath());
    return text === null ? null : parseChoiceFile(text, this.choicePath());
  }

  /** Removes the override, so the workflow's own settings apply again. */
  async clearChoice(): Promise<void> {
    await rm(this.choicePath(), { force: true });
  }

  private choicePath(): string {
    return join(this.path, "choice.json");
  }

  /**
   * Records when each fallback chain element may be tried again. Written whole and renamed, like the
   * choice file, so the loop never reads half of it.
   */
  async writeRotation(state: RotationState): Promise<void> {
    await ensurePrivateDir(this.path);
    const temporary = join(this.path, "rotation.json.tmp");
    await writeFile(temporary, JSON.stringify(state));
    await rename(temporary, join(this.path, "rotation.json"));
  }

  /** The recorded rotation state, empty before any was written; a file that is not one is refused with its path. */
  async readRotation(): Promise<RotationState> {
    const path = join(this.path, "rotation.json");
    const text = await readTextIfPresent(path);
    return text === null ? { limited: {} } : parseRotationFile(text, path);
  }

  async requestStop(): Promise<void> {
    await ensurePrivateDir(this.path);
    await writeFile(join(this.path, "STOP"), "");
  }

  async stopRequested(): Promise<boolean> {
    return readFile(join(this.path, "STOP")).then(
      () => true,
      () => false,
    );
  }

  async clearStop(): Promise<void> {
    await rm(join(this.path, "STOP"), { force: true });
  }

  /** Holds the loop between iterations and freezes pending ask timeouts until {@link clearPause}. */
  async requestPause(reason?: string): Promise<PauseState> {
    await ensurePrivateDir(this.path);
    const state: PauseState = {
      reason: reason !== undefined && reason.trim() !== "" ? reason.trim() : null,
      at: new Date().toISOString(),
    };
    const temporary = join(this.path, "PAUSE.tmp");
    await writeFile(temporary, JSON.stringify(state));
    await rename(temporary, join(this.path, "PAUSE"));
    return state;
  }

  /** Current pause state, or null when the loop is not paused. */
  async readPause(): Promise<PauseState | null> {
    const text = await readTextIfPresent(join(this.path, "PAUSE"));
    if (text === null) return null;
    try {
      const parsed = JSON.parse(text) as { reason?: unknown; at?: unknown };
      return {
        reason: typeof parsed.reason === "string" && parsed.reason !== "" ? parsed.reason : null,
        at: typeof parsed.at === "string" ? parsed.at : "",
      };
    } catch {
      return { reason: text.trim() || null, at: "" };
    }
  }

  async clearPause(): Promise<void> {
    await rm(join(this.path, "PAUSE"), { force: true });
  }

  /** Queues a mid-turn redirect for the live loop to cancel the current turn and deliver at once. */
  async writeSteer(text: string, why?: string): Promise<SteerMessage> {
    await ensurePrivateDir(this.path);
    const message: SteerMessage = { text, ...(why === undefined ? {} : { why }), at: new Date().toISOString() };
    const temporary = join(this.path, "steer.json.tmp");
    await writeFile(temporary, JSON.stringify(message));
    await rename(temporary, join(this.path, "steer.json"));
    return message;
  }

  /** Reads and clears a pending steer message, or returns null when none is waiting. */
  async takeSteer(): Promise<SteerMessage | null> {
    const path = join(this.path, "steer.json");
    const text = await readTextIfPresent(path);
    if (text === null) return null;
    await rm(path, { force: true });
    try {
      const parsed = JSON.parse(text) as { text?: unknown; why?: unknown; at?: unknown };
      if (typeof parsed.text !== "string" || parsed.text === "") return null;
      return {
        text: parsed.text,
        ...(typeof parsed.why === "string" ? { why: parsed.why } : {}),
        at: typeof parsed.at === "string" ? parsed.at : "",
      };
    } catch {
      return null;
    }
  }

  async clearSteer(): Promise<void> {
    await rm(join(this.path, "steer.json"), { force: true });
  }

  /**
   * Records this process as the loop; refuses when another live loop already
   * owns the directory. A stop request belongs to the loop that was running:
   * taking the lock spends it, otherwise a restart after `ctl stop` would stop
   * at its first preflight. A refused lock leaves it for the loop that holds it.
   */
  async acquireLock(
    pid: number,
    isAlive: (pid: number) => boolean,
  ): Promise<void> {
    await ensurePrivateDir(this.path);
    const holder = await this.lockHolder();
    if (holder !== null && holder !== pid && isAlive(holder)) {
      throw new Error(
        `autopilot already runs here as pid ${holder} (${this.path}/loop.pid)`,
      );
    }
    await writeFile(join(this.path, "loop.pid"), String(pid));
    await this.clearStop();
    await this.clearSteer();
  }

  async lockHolder(): Promise<number | null> {
    const text = (await readTextIfPresent(join(this.path, "loop.pid"))) ?? "";
    const pid = Number(text.trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }

  async releaseLock(): Promise<void> {
    await rm(join(this.path, "loop.pid"), { force: true });
  }
}

function parseEventLine(line: string): JournalEvent[] {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null
      ? [parsed as JournalEvent]
      : [];
  } catch {
    return [];
  }
}

/** Signal 0 only checks that the process exists. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
