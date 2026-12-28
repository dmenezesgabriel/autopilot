import { basename } from "node:path";
import { splitRepo } from "./ctl.ts";
import { messageOf } from "./error-message.ts";
import { splitFlag } from "./flags.ts";
import { readHostReadings, readProcEntries } from "./preflight.ts";
import { exclusiveBytes, inspectWorktrees, removeWorktree, type Accepted, type HostFacts, type LinkedWorktree, type WorktreeState } from "./worktrees.ts";

const GIB = 1024 ** 3;
const ORDER: readonly WorktreeState[] = ["finished", "recent", "kept", "missing"];

type SizedWorktree = LinkedWorktree & { freesBytes: number | null };

/**
 * `autopilot worktrees [--json]` lists the repository's linked worktrees and which can go;
 * `autopilot worktrees remove <name>... [--discard <ignored path>]... [--unmerged]` removes the ones named, exit 1 if
 * any was refused.
 *
 * @example
 * await worktreesCommand(["remove", "fix-1"]); // { output: "removed /w/fix-1 (branch fix-1 stays)", code: 0 }
 */
export async function worktreesCommand(args: string[]): Promise<{ output: string; code: number }> {
  const { repoRoot, rest: afterRepo } = splitRepo(args, process.cwd());
  const { discard, rest } = splitDiscards(afterRepo);
  const host: HostFacts = { nowMs: Date.now(), processes: await readProcEntries() };
  if (rest[0] === "remove") {
    const names = rest.slice(1).filter((word) => word !== "--unmerged");
    return removeEach(repoRoot, names, host, { discard, unmerged: rest.includes("--unmerged") });
  }
  const stray = rest.find((word) => word !== "--json");
  if (stray !== undefined) throw new Error(`worktrees: unknown argument ${JSON.stringify(stray)}, expected --json or remove <name>...`);
  const worktrees = await withSizes(await inspectWorktrees(repoRoot, host, { discard }));
  const freeBytes = (await readHostReadings(repoRoot)).freeBytes ?? null;
  const output = rest.includes("--json") ? JSON.stringify({ freeBytes, worktrees }, null, 2) : formatWorktrees(repoRoot, freeBytes, worktrees);
  return { output, code: 0 };
}

/** The listing as text: what can go first, and last the one command that removes it. */
export function formatWorktrees(repoRoot: string, freeBytes: number | null, worktrees: readonly SizedWorktree[]): string {
  const free = freeBytes === null ? "free disk space unreadable" : `${gib(freeBytes)} free on disk`;
  if (worktrees.length === 0) return `no linked worktrees, ${free}`;
  const finished = worktrees.filter(({ state }) => state === "finished");
  // A checkout on no branch is often held at one commit on purpose, to compare against: remove it by name.
  const named = finished.filter(({ branch }) => branch !== null);
  const freed = named.reduce((sum, { freesBytes }) => sum + (freesBytes ?? 0), 0);
  const sorted = worktrees.toSorted((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || (b.freesBytes ?? 0) - (a.freesBytes ?? 0));
  return [
    `${worktrees.length} linked ${worktrees.length === 1 ? "worktree" : "worktrees"}, ${free}; removing the finished ones frees ${gib(freed)}`,
    ...sorted.map(lineOf),
    ...(named.length === 0 ? [] : [`remove the finished: autopilot worktrees remove ${named.map(({ path }) => shellWord(nameOf(path, worktrees))).join(" ")} --repo ${shellWord(repoRoot)}`]),
  ].join("\n");
}

/** What `remove` takes for this worktree: its directory name, or its path when another shares the name or it reads as a flag. */
function nameOf(path: string, worktrees: readonly LinkedWorktree[]): string {
  const name = basename(path);
  const isShared = worktrees.filter((tree) => basename(tree.path) === name).length > 1;
  return isShared || !/^\w[\w.@+-]*$/.test(name) ? path : name;
}

function shellWord(text: string): string {
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

function lineOf(tree: SizedWorktree): string {
  const notes: Record<WorktreeState, string> = {
    finished: tree.branch === null ? "  on no branch, so perhaps kept to compare against: remove it by name" : "",
    recent: "  merged, but under a day old: remove it by name once its agent has ended",
    kept: `  ${tree.keep.join("; ")}`,
    missing: "  directory already gone: `git worktree prune` forgets it",
  };
  return `${tree.state.padEnd(9)} ${(tree.freesBytes === null ? "?" : gib(tree.freesBytes)).padStart(9)}  ${tree.path}${notes[tree.state]}`;
}

function gib(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GiB`;
}

/** One tree at a time: measuring reads every file's size, and the disk may be the busy part of the host. */
async function withSizes(worktrees: readonly LinkedWorktree[]): Promise<SizedWorktree[]> {
  const sized: SizedWorktree[] = [];
  for (const tree of worktrees) sized.push({ ...tree, freesBytes: await exclusiveBytes(tree.path) });
  return sized;
}

async function removeEach(repoRoot: string, names: readonly string[], host: HostFacts, accepted: Accepted): Promise<{ output: string; code: number }> {
  const flag = names.find((name) => name.startsWith("-"));
  if (flag !== undefined) throw new Error(`worktrees remove: unknown argument ${JSON.stringify(flag)}, expected worktree names, --discard <ignored path> or --unmerged`);
  if (names.length === 0) throw new Error("worktrees remove names at least one worktree; `autopilot worktrees` lists them");
  const lines: string[] = [];
  let code = 0;
  for (const name of names) {
    try {
      const { path, branch } = await removeWorktree(repoRoot, name, host, accepted);
      lines.push(`removed ${path}${branch === null ? "" : ` (branch ${branch} stays)`}`);
    } catch (error) {
      code = 1;
      lines.push(`refused: ${messageOf(error)}`);
    }
  }
  return { output: lines.join("\n"), code };
}

function splitDiscards(args: string[]): { discard: string[]; rest: string[] } {
  const { value, rest } = splitFlag(args, "--discard", "an ignored path in the worktree");
  if (value === null) return { discard: [], rest };
  const next = splitDiscards(rest);
  return { discard: [value, ...next.discard], rest: next.rest };
}
