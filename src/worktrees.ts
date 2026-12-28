import { execFile } from "node:child_process";
import { access, lstat, readFile, stat, unlink } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { gitDirOf, gitEnv } from "./git-probe.ts";
import type { ProcEntry } from "./preflight.ts";

const run = promisify(execFile);

/** Under a day since its last commit or checkout, a merged worktree may be a helper that has only just started. */
const RECENT_MS = 24 * 60 * 60_000;

/** What an install or a tool's next run restores, with everything inside. Any other ignored path may be the only copy. */
const CACHES = new Set([
  "node_modules", ".venv", ".gradle", ".kotlin",
  "__pycache__", ".pytest_cache", ".ruff_cache", ".mypy_cache", ".coverage",
]);

/** What a build restores, but only when git ignores the directory itself: people keep files of their own under these names. */
const BUILD_DIRECTORIES = new Set(["target", "build", "dist", "out"]);

/** Files git keeps in a worktree's git directory while an operation waits to be continued. */
const OPERATIONS: ReadonlyArray<readonly [file: string, name: string]> = [
  ["BISECT_LOG", "bisect"], ["rebase-merge", "rebase"], ["rebase-apply", "rebase"],
  ["MERGE_HEAD", "merge"], ["CHERRY_PICK_HEAD", "cherry-pick"], ["REVERT_HEAD", "revert"],
];

/** An ignored file larger than this is not compared with the main checkout's copy; it is kept. */
const COMPARED_BYTES = 16 * 1024 * 1024;

/** What a decision reads from the host, passed in so that one listing judges every worktree by the same facts. */
export type HostFacts = { nowMs: number; processes: readonly ProcEntry[] };

/** What the caller has looked at and accepts: ignored paths it does not need, and commits left on their branch only. */
export type Accepted = { discard?: readonly string[]; unmerged?: boolean };

/**
 * `finished`: its work is on the main branch and removing it loses nothing. `recent`: the same, but under a day old.
 * `kept`: `keep` says what would be lost or disturbed. `missing`: git still lists it, its directory is gone.
 */
export type WorktreeState = "finished" | "recent" | "kept" | "missing";

export type LinkedWorktree = {
  path: string;
  /** Null when the worktree is on no branch. */
  branch: string | null;
  state: WorktreeState;
  /** Why it is kept, one reason each; empty unless `kept`. */
  keep: string[];
};

type GitEntry = { path: string; head: string; branch: string | null; locked: string | null };

/**
 * Every worktree linked to `repoRoot`'s repository, the main checkout left out, with whether it can go. Changes
 * nothing.
 *
 * @example
 * await inspectWorktrees(".", { nowMs: Date.now(), processes: await readProcEntries() });
 * // [{ path: "/w/fix-1", branch: "fix-1", state: "kept", keep: ["1 commit not on main"] }]
 */
export async function inspectWorktrees(
  repoRoot: string,
  host: HostFacts,
  accepted: Accepted = {},
): Promise<LinkedWorktree[]> {
  const linked = await linkedWorktreesOf(repoRoot);
  if (linked.length === 0) return [];
  const bases = await mainBranchRefs(repoRoot);
  const found: LinkedWorktree[] = [];
  // One at a time: a repository can have forty, and each needs several git processes.
  for (const entry of linked) found.push(await inspect(repoRoot, entry, bases, host, accepted));
  return found;
}

/**
 * Removes the linked worktree called `name` (its directory name or path) and leaves its branch, so no commit is
 * lost. It is judged again first, and refused with the reasons when it is kept; git is never given `--force`.
 */
export async function removeWorktree(
  repoRoot: string,
  name: string,
  host: HostFacts,
  accepted: Accepted = {},
): Promise<LinkedWorktree> {
  const linked = await linkedWorktreesOf(repoRoot);
  const matches = linked.filter(({ path }) => basename(path) === name || path === resolve(name));
  const [entry] = matches;
  if (entry === undefined || matches.length > 1) {
    const known = linked.map(({ path }) => path).join(", ") || "none";
    throw new Error(`${matches.length > 1 ? "more than one" : "no"} linked worktree ${JSON.stringify(name)}; linked: ${known}`);
  }
  const tree = await inspect(repoRoot, entry, await mainBranchRefs(repoRoot), host, accepted);
  if (tree.state === "missing") throw new Error(`${name} has no directory left; \`git worktree prune\` forgets it`);
  if (tree.state === "kept") throw new Error(`${name} is kept: ${tree.keep.join("; ")}`);
  for (const path of await dependencyLinks(tree.path, await statusOf(tree.path))) await unlink(join(tree.path, path));
  await git(repoRoot, ["worktree", "remove", "--", tree.path]);
  return tree;
}

/**
 * The disk space deleting `directory` would free, or null where `find` cannot say (it needs GNU find). A file with a
 * second hard link is left out: package managers share files that way, and 18 worktrees that looked like 1.1 GB each
 * freed 1.4 GB together (2026-12-27). `find` costs a sixth of the CPU that reading each file's size here did.
 */
export async function exclusiveBytes(directory: string): Promise<number | null> {
  try {
    const { stdout } = await run("find", [directory, "-type", "f", "-links", "1", "-printf", "%b\\n"], { maxBuffer: 256 * 1024 * 1024 });
    return stdout.split("\n").reduce((sum, blocks) => sum + Number(blocks) * 512, 0);
  } catch {
    return null;
  }
}

async function inspect(
  repoRoot: string,
  entry: GitEntry,
  bases: readonly string[],
  host: HostFacts,
  accepted: Accepted = {},
): Promise<LinkedWorktree> {
  const { path, branch } = entry;
  if (!(await exists(path))) return { path, branch, state: "missing", keep: [] };
  const main = (await worktreeEntries(repoRoot))[0]?.path ?? repoRoot;
  const keep = [
    ...(entry.locked === null ? [] : [`locked: ${entry.locked || "no reason given"}`]),
    ...usersOf(path, host.processes),
    ...(await operationsIn(path)),
    ...(await unsavedFilesIn(path, main, accepted.discard ?? [])),
    ...(await unmergedCommits(repoRoot, entry, bases, accepted.unmerged ?? false)),
  ];
  if (keep.length > 0) return { path, branch, state: "kept", keep };
  const idleMs = host.nowMs - (await lastMoveMs(path));
  return { path, branch, state: idleMs < RECENT_MS ? "recent" : "finished", keep };
}

function usersOf(path: string, processes: readonly ProcEntry[]): string[] {
  const users = processes.filter(({ cwd }) => cwd === path || cwd.startsWith(path + sep));
  const [first] = users;
  if (first === undefined) return [];
  const more = users.length > 1 ? ` and ${users.length - 1} more` : "";
  return [`in use by pid ${first.pid} (${first.cmdline.replace(/\s+/g, " ").slice(0, 60)})${more}`];
}

/** A paused operation can leave a clean tree, and removing the worktree deletes its state. */
async function operationsIn(path: string): Promise<string[]> {
  const gitDir = (await gitDirOf(path)) ?? path;
  const waiting = await Promise.all(OPERATIONS.map(([file]) => exists(join(gitDir, file))));
  return OPERATIONS.filter((_, at) => waiting[at]).map(([, name]) => `git ${name} in progress`);
}

/**
 * Work that exists only in this directory. Git itself refuses to remove uncommitted changes, but deletes ignored files
 * and edits hidden from its status without a word.
 */
async function unsavedFilesIn(path: string, main: string, discard: readonly string[]): Promise<string[]> {
  const entries = await statusOf(path);
  const links = await dependencyLinks(path, entries);
  const changed = entries.filter(({ code }) => code !== "!!").map((entry) => entry.path).filter((file) => !links.includes(file));
  const ignored = entries.filter(({ code }) => code === "!!").map((entry) => entry.path);
  const candidates = ignored.filter((file) => !isRestorable(file) && !isDiscarded(file, discard));
  const copied = await Promise.all(candidates.map((file) => isSameFile(join(path, file), join(main, file))));
  const precious = candidates.filter((_, at) => !copied[at]);
  return [
    ...listed("uncommitted changes", changed),
    ...listed("files hidden from git status", await hiddenFilesIn(path)),
    ...listed("ignored files", precious),
  ];
}

/** Whether the main checkout holds the same file: a hook or a local setting copied in when the worktree was made. */
async function isSameFile(path: string, mainPath: string): Promise<boolean> {
  const [own, other] = await Promise.all([path, mainPath].map((file) => lstat(file).catch(() => null)));
  if (!own?.isFile() || !other?.isFile() || own.size !== other.size || own.size > COMPARED_BYTES) return false;
  const [ownBytes, otherBytes] = await Promise.all([readFile(path), readFile(mainPath)]);
  return ownBytes.equals(otherBytes);
}

/** `file` as git status gives it: a directory ends in a slash. */
function isRestorable(file: string): boolean {
  return file.split("/").some((part) => CACHES.has(part)) || (file.endsWith("/") && BUILD_DIRECTORIES.has(basename(file)));
}

function isDiscarded(file: string, discard: readonly string[]): boolean {
  const bare = file.replace(/\/$/, "");
  return discard.map((path) => path.replace(/\/$/, "")).some((path) => bare === path || bare.startsWith(`${path}/`));
}

function listed(what: string, files: readonly string[]): string[] {
  if (files.length === 0) return [];
  const more = files.length > 5 ? ` and ${files.length - 5} more` : "";
  return [`${what}: ${files.slice(0, 5).join(", ")}${more}`];
}

async function unmergedCommits(repoRoot: string, entry: GitEntry, bases: readonly string[], accepted: boolean): Promise<string[]> {
  const count = Number(await git(repoRoot, ["rev-list", "--count", entry.head, "--not", ...bases]));
  if (count === 0) return [];
  // The branch outlives the worktree and holds the commits. Without one they die with it, whatever the caller accepts.
  if (entry.branch !== null && accepted) return [];
  if (entry.branch !== null && (await isContentOnAny(repoRoot, entry.head, bases))) return [];
  return [`${count} ${count === 1 ? "commit" : "commits"} not on ${shortName(bases[0] ?? "")}`];
}

/** Whether merging `head` into a base would change nothing there: how a squash or a cherry-pick leaves a branch. */
async function isContentOnAny(repoRoot: string, head: string, bases: readonly string[]): Promise<boolean> {
  for (const base of bases) {
    const tree = await git(repoRoot, ["rev-parse", `${base}^{tree}`]);
    // Exits 1 on a conflict, and older git has no --write-tree: neither proves the work is there.
    const merged = await git(repoRoot, ["merge-tree", "--write-tree", base, head]).catch(() => null);
    if (merged === tree) return true;
  }
  return false;
}

/** The main branch, local and on origin when each exists; the main checkout's own branch when origin names none. */
async function mainBranchRefs(repoRoot: string): Promise<string[]> {
  const origin = await git(repoRoot, ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]).catch(() => null);
  const main = (await worktreeEntries(repoRoot))[0];
  if (origin === null) return [main?.branch == null ? main?.head ?? "HEAD" : `refs/heads/${main.branch}`];
  const local = `refs/heads/${shortName(origin)}`;
  const hasLocal = await git(repoRoot, ["show-ref", "--verify", local]).then(() => true, () => false);
  return hasLocal ? [local, origin] : [origin];
}

function shortName(ref: string): string {
  return ref.replace(/^refs\/(heads|remotes\/origin)\//, "");
}

async function lastMoveMs(path: string): Promise<number> {
  const gitDir = (await gitDirOf(path)) ?? path;
  const times = await Promise.all(["HEAD", "logs/HEAD"].map((file) => stat(join(gitDir, file)).then((s) => s.mtimeMs, () => 0)));
  return Math.max(...times);
}

async function linkedWorktreesOf(repoRoot: string): Promise<GitEntry[]> {
  return (await worktreeEntries(repoRoot)).slice(1);
}

/** As `git worktree list` gives them: the main checkout first. */
async function worktreeEntries(repoRoot: string): Promise<GitEntry[]> {
  const blocks = (await git(repoRoot, ["worktree", "list", "--porcelain", "-z"])).split("\0\0");
  return blocks.filter((block) => block !== "").map(entryOf);
}

function entryOf(block: string): GitEntry {
  const fields = new Map(block.split("\0").map((line) => {
    const space = `${line} `.indexOf(" ");
    return [line.slice(0, space), line.slice(space + 1)];
  }));
  return {
    path: fields.get("worktree") ?? "",
    head: fields.get("HEAD") ?? "",
    branch: fields.get("branch")?.replace(/^refs\/heads\//, "") ?? null,
    locked: fields.get("locked") ?? null,
  };
}

type StatusEntry = { code: string; path: string };

async function statusOf(path: string): Promise<StatusEntry[]> {
  // The user's own config can hide untracked files or submodule edits, so both are asked for.
  const output = await git(path, ["status", "--porcelain", "-z", "--no-renames", "--ignored=matching", "--untracked-files=normal", "--ignore-submodules=none"]);
  return output.split("\0").filter((line) => line !== "").map((line) => ({ code: line.slice(0, 2), path: line.slice(3) }));
}

/** Files marked assume-unchanged (a lower-case tag) or skip-worktree (S); a sparse checkout marks the ones it leaves out. */
async function hiddenFilesIn(path: string): Promise<string[]> {
  const tagged = (await git(path, ["ls-files", "-v", "-z"])).split("\0").filter((line) => /^[a-zS] /.test(line));
  const files = tagged.map((line) => line.slice(2));
  const present = await Promise.all(files.map((file) => exists(join(path, file))));
  return files.filter((_, at) => present[at]);
}

/** Untracked links to another checkout's dependencies: `node_modules/` in .gitignore does not match a symlink. */
async function dependencyLinks(path: string, entries: readonly StatusEntry[]): Promise<string[]> {
  const named = entries.filter((entry) => entry.code === "??" && CACHES.has(basename(entry.path))).map((entry) => entry.path);
  const links = await Promise.all(named.map((file) => isSymlink(join(path, file))));
  return named.filter((_, at) => links[at]);
}

function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false);
}

function isSymlink(path: string): Promise<boolean> {
  return lstat(path).then((file) => file.isSymbolicLink(), () => false);
}

/** Never takes the index lock, so listing worktrees cannot make a running agent's own git command fail. */
async function git(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await run("git", ["--no-optional-locks", ...args], { cwd, env: gitEnv(), maxBuffer: 64 * 1024 * 1024 });
  return stdout.trimEnd();
}
