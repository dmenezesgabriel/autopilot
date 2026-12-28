import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { countCommitsIn, type CommitRange } from "./commit-graph.ts";
import type { GitProbe } from "./iteration.ts";

const run = promisify(execFile);

/** Non-interactive C-locale environment so git output never varies by locale or blocks on a credential prompt. */
export function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" };
}

/**
 * Whether git ignores `path` (a file inside the run directory, so `dir/`, `dir/*` and `dir` patterns all count),
 * or null when git cannot say: the path is outside the repository, or this is not a repository.
 */
export async function isIgnoredByGit(repoRoot: string, path: string): Promise<boolean | null> {
  try {
    await run("git", ["check-ignore", "-q", "--", path], { cwd: repoRoot, env: gitEnv() });
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === 1 ? false : null;
  }
}

/**
 * The absolute path of this checkout's git metadata directory (`<repo>/.git` for a main checkout, or
 * `<repo>/.git/worktrees/<name>` for a linked worktree), or null when `repoRoot` is not a git repository.
 */
export async function gitDirOf(repoRoot: string): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["rev-parse", "--path-format=absolute", "--git-dir"], {
      cwd: repoRoot,
      env: gitEnv(),
    });
    const dir = stdout.trim();
    return dir === "" ? null : dir;
  } catch {
    return null;
  }
}

/** Short hash and single-line subject of one commit. */
export type CommitSummary = { hash: string; subject: string };

/** Reads the two git facts an iteration is judged by: the commit at HEAD and whether the tree is clean. */
export class GitCli implements GitProbe {
  constructor(private readonly repoRoot: string) {}

  async head(): Promise<string> {
    const { stdout } = await run("git", ["rev-parse", "HEAD"], {
      cwd: this.repoRoot,
      env: gitEnv(),
    });
    return stdout.trim();
  }

  async isClean(): Promise<boolean> {
    const { stdout } = await run("git", ["status", "--porcelain"], {
      cwd: this.repoRoot,
      env: gitEnv(),
    });
    return stdout.trim() === "";
  }

  /**
   * How many commits each range's `to` has that its `from` does not: what an iteration shipped, by the heads the
   * journal recorded. Null when git no longer has one of them, such as after a history rewrite. One git process
   * answers every range: one per range started 416 at once for a report over one repository (2026-12-26).
   */
  async countCommits(ranges: readonly CommitRange[]): Promise<Array<number | null>> {
    const heads = new Set(ranges.filter(({ from, to }) => from !== to).flatMap(({ from, to }) => [from, to]));
    if (heads.size === 0) return ranges.map(() => 0);
    const pending = run("git", ["rev-list", "--topo-order", "--parents", "--ignore-missing", "--stdin"], { cwd: this.repoRoot, env: gitEnv(), maxBuffer: 256 * 1024 * 1024 });
    pending.child.stdin?.end([...heads].join("\n"));
    const { stdout } = await pending;
    return countCommitsIn(stdout, ranges);
  }

  /** Non-merge commit short hashes and subjects that `to` has and `from` does not, newest first. */
  async commitSubjects(from: string, to: string): Promise<CommitSummary[]> {
    if (from === to) return [];
    const { stdout } = await run(
      "git",
      ["log", "-z", "--no-merges", "--format=%h%n%s", `${from}..${to}`],
      { cwd: this.repoRoot, env: gitEnv(), maxBuffer: 16 * 1024 * 1024 },
    );
    return stdout
      .split("\0")
      .filter((entry) => entry !== "")
      .map((entry) => {
        const { commit, message } = commitOf(entry);
        return { hash: commit, subject: message };
      });
  }

  /** Files changed between `from` and `to`, relative to the repository root; empty when unchanged. */
  async changedFiles(from: string, to: string): Promise<string[]> {
    if (from === to) return [];
    const { stdout } = await run(
      "git",
      ["diff", "--name-only", `${from}..${to}`],
      { cwd: this.repoRoot, env: gitEnv(), maxBuffer: 16 * 1024 * 1024 },
    );
    return stdout.split("\n").filter((line) => line !== "");
  }

  /**
   * The values of trailer `key` on each commit `to` has that `from` does not, oldest first; commits without it are
   * left out. A trailer block counts in any paragraph after the subject, not only the last: git's `%(trailers)` reads
   * only the last, and a harness that appends its own paragraphs after the worker's message (Devin's "Generated with"
   * and Co-Authored-By) left `Order-Done` outside it, so no order closed (a live loop, 2026-12-04).
   */
  async trailerValues(from: string, to: string, key: string): Promise<Array<{ commit: string; value: string }>> {
    if (from === to) return [];
    // -z ends each commit with NUL, a byte git refuses in a message, so no message can break the framing.
    const { stdout } = await run("git", ["log", "-z", "--reverse", "--format=%H%n%B", `${from}..${to}`], { cwd: this.repoRoot, env: gitEnv(), maxBuffer: 64 * 1024 * 1024 });
    const found: Array<{ commit: string; value: string }> = [];
    for (const entry of stdout.split("\0").filter((text) => text !== "")) {
      const { commit, message } = commitOf(entry);
      const values = await this.trailerValuesIn(message, key);
      if (values.length > 0) found.push({ commit, value: values.join(",") });
    }
    return found;
  }

  /** Every value of `key` in the trailer blocks of `message`'s paragraphs, each read by git's own parser. */
  private async trailerValuesIn(message: string, key: string): Promise<string[]> {
    const values: string[] = [];
    for (const paragraph of paragraphsAfterSubject(message)) {
      const trailers = await this.parsedTrailers(paragraph);
      values.push(...trailers.filter((trailer) => trailer.key.toLowerCase() === key.toLowerCase()).map((trailer) => trailer.value));
    }
    return values;
  }

  /**
   * Git's reading of one paragraph as a trailer block: unfolded, normalized to `<key>: <value>` lines, nothing when
   * the paragraph is not one. Git never reads trailers from a message's first paragraph, so the paragraph is given
   * after a placeholder subject; the separator is pinned to `:` so a user's `trailer.separators` cannot change it.
   */
  private async parsedTrailers(paragraph: string): Promise<Trailer[]> {
    const pending = run("git", ["-c", "trailer.separators=:", "interpret-trailers", "--parse"], { cwd: this.repoRoot, env: gitEnv() });
    pending.child.stdin?.end(`subject\n\n${paragraph}\n`);
    const { stdout } = await pending;
    return stdout.split("\n").filter((line) => line !== "").map(trailerOf);
  }
}

/** One trailer as git's `--parse` prints it. */
type Trailer = { key: string; value: string };

/** A line git's `--parse` printed: `<key>: <value>`, the separator pinned to `:`. */
function trailerOf(line: string): Trailer {
  const colon = line.indexOf(":");
  return { key: line.slice(0, colon), value: line.slice(colon + 1).trim() };
}

/** One `git log -z --format=%H%n%B` entry: the hash on the first line, the message after it. */
function commitOf(entry: string): { commit: string; message: string } {
  const newline = entry.indexOf("\n");
  return { commit: entry.slice(0, newline), message: entry.slice(newline + 1) };
}

/**
 * A commit message's paragraphs after the first, as git splits them: runs of lines separated by lines that hold
 * only spaces, tabs or carriage returns (git's `is_blank_line`). The first is the subject, where git reads no trailers.
 *
 * @example
 * paragraphsAfterSubject("ship\n\nbody\n \nOrder-Done: 2\n"); // ["body", "Order-Done: 2"]
 */
export function paragraphsAfterSubject(message: string): string[] {
  const paragraphs: string[][] = [[]];
  for (const line of message.split("\n")) {
    if (isBlankLine(line)) {
      paragraphs.push([]);
      continue;
    }
    paragraphs.at(-1)?.push(line);
  }
  return paragraphs.filter((lines) => lines.length > 0).slice(1).map((lines) => lines.join("\n"));
}

function isBlankLine(line: string): boolean {
  return [...line].every((character) => character === " " || character === "\t" || character === "\r");
}
