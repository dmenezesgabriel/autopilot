import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitProbe } from "./iteration.ts";

const run = promisify(execFile);

/**
 * Whether git ignores `path` (a file inside the run directory, so `dir/`, `dir/*` and `dir` patterns all count),
 * or null when git cannot say: the path is outside the repository, or this is not a repository.
 */
export async function isIgnoredByGit(repoRoot: string, path: string): Promise<boolean | null> {
  try {
    await run("git", ["check-ignore", "-q", "--", path], { cwd: repoRoot });
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === 1 ? false : null;
  }
}

/** Reads the two git facts an iteration is judged by: the commit at HEAD and whether the tree is clean. */
export class GitCli implements GitProbe {
  constructor(private readonly repoRoot: string) {}

  async head(): Promise<string> {
    const { stdout } = await run("git", ["rev-parse", "HEAD"], {
      cwd: this.repoRoot,
    });
    return stdout.trim();
  }

  async isClean(): Promise<boolean> {
    const { stdout } = await run("git", ["status", "--porcelain"], {
      cwd: this.repoRoot,
    });
    return stdout.trim() === "";
  }

  /** How many commits `to` has that `from` does not: what an iteration shipped, by the heads the journal recorded. */
  async countCommits(from: string, to: string): Promise<number> {
    if (from === to) return 0;
    const { stdout } = await run(
      "git",
      ["rev-list", "--count", "--no-merges", `${from}..${to}`],
      { cwd: this.repoRoot },
    );
    return Number(stdout.trim());
  }

  /** The values of trailer `key` on each commit `to` has that `from` does not, oldest first; commits without it are left out. */
  async trailerValues(from: string, to: string, key: string): Promise<Array<{ commit: string; value: string }>> {
    if (from === to) return [];
    // Hash and whole message per commit, split by bytes a message cannot hold: see keyLineValues for why not %(trailers).
    const { stdout } = await run("git", ["log", "--reverse", "--format=%H%x00%B%x01", `${from}..${to}`], { cwd: this.repoRoot });
    return stdout.split("\x01").flatMap((entry) => {
      const [commit = "", message = ""] = entry.trim().split("\x00");
      const value = keyLineValues(message, key).join(",");
      return value === "" ? [] : [{ commit, value }];
    });
  }
}

/**
 * The values of every line of `message` that is exactly `<key>: <value>` (key case-insensitive, as git's are), in any
 * paragraph. Git's own `%(trailers)` reads only the last paragraph, and a harness that appends its sign-off after the
 * worker's text (Devin's "Generated with" and Co-Authored-By) left `Order-Done` outside it, so no order closed.
 *
 * @example
 * keyLineValues("ship\n\nOrder-Done: 2\n\nCo-Authored-By: Devin", "Order-Done"); // ["2"]
 */
export function keyLineValues(message: string, key: string): string[] {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const line = new RegExp(`^${escaped}:[ \\t]*(\\S.*?)[ \\t]*$`, "gim");
  return [...message.matchAll(line)].map((match) => match[1] ?? "");
}
