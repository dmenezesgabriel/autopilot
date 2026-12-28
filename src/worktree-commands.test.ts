import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { cli } from "./cli.ts";
import { formatWorktrees, worktreesCommand } from "./worktree-commands.ts";

const GIB = 1024 ** 3;

describe("formatWorktrees", () => {
  it("lists what can go first, with the space it frees and the command that removes it", () => {
    const text = formatWorktrees("/r", 6 * GIB, [
      { path: "/w/ahead", branch: "ahead", state: "kept", keep: ["2 commits not on main"], freesBytes: 5 * GIB },
      { path: "/w/done", branch: "done", state: "finished", keep: [], freesBytes: 1.5 * GIB },
      { path: "/w/before", branch: null, state: "finished", keep: [], freesBytes: null },
      { path: "/w/fresh", branch: "fresh", state: "recent", keep: [], freesBytes: GIB / 4 },
      { path: "/w/gone", branch: null, state: "missing", keep: [], freesBytes: 0 },
    ]);

    assert.equal(text, [
      "5 linked worktrees, 6.0 GiB free on disk; removing the finished ones frees 1.5 GiB",
      "finished    1.5 GiB  /w/done",
      "finished          ?  /w/before  on no branch, so perhaps kept to compare against: remove it by name",
      "recent      0.3 GiB  /w/fresh  merged, but under a day old: remove it by name once its agent has ended",
      "kept        5.0 GiB  /w/ahead  2 commits not on main",
      "missing     0.0 GiB  /w/gone  directory already gone: `git worktree prune` forgets it",
      "remove the finished: autopilot worktrees remove done --repo /r",
    ].join("\n"));
  });

  it("gives a command the shell reads as the worktrees listed, whatever their directories are called", () => {
    const paths = ["/w/my wt", "/w/it's", "/w/-dash", "/a/dup", "/b/dup", "/w/plain"];
    const text = formatWorktrees("/my repo", GIB, paths.map((path) => ({
      path, branch: "b", state: path === "/b/dup" ? "kept" as const : "finished" as const, keep: [], freesBytes: 0,
    })));

    const command = text.slice(text.lastIndexOf("autopilot worktrees remove "));
    const words = execFileSync("sh", ["-c", `autopilot() { printf '%s\\n' "$@"; }; ${command}`], { encoding: "utf8" });

    assert.deepEqual(words.trim().split("\n"), ["worktrees", "remove", "/w/my wt", "/w/it's", "/w/-dash", "/a/dup", "plain", "--repo", "/my repo"]);
  });

  it("says when there is nothing to look at", () => {
    assert.equal(formatWorktrees("/r", GIB, []), "no linked worktrees, 1.0 GiB free on disk");
  });
});

describe("autopilot worktrees", () => {
  let root = "";
  let repo = "";
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "worktree-commands-")));
    repo = join(root, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    await writeFile(join(repo, ".gitignore"), "*.log\n");
    git("add", ".");
    git("-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init");
    git("worktree", "add", "-q", "-b", "one", join(root, "one"));
    git("worktree", "add", "-q", "-b", "two", join(root, "two"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("removes what it is told to, reports each refusal, and exits 1 when one was refused", async () => {
    await writeFile(join(root, "two/run.log"), "evidence");

    const { output, code } = await worktreesCommand(["remove", "two", "one", "--repo", repo]);

    assert.equal(code, 1);
    assert.match(output, /^refused: two is kept: ignored files: run\.log\nremoved .*\/one \(branch one stays\)$/);
    assert.deepEqual([await exists(join(root, "one")), await exists(join(root, "two"))], [false, true]);
  });

  it("removes a worktree whose ignored files are named with --discard", async () => {
    await writeFile(join(root, "two/run.log"), "not needed");

    const { code } = await worktreesCommand(["remove", "two", "--discard", "run.log", "--repo", repo]);

    assert.equal(code, 0);
    assert.equal(await exists(join(root, "two")), false);
  });

  it("removes a worktree whose commits stay on its branch with --unmerged", async () => {
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "ahead"], { cwd: join(root, "two") });

    const { output, code } = await worktreesCommand(["remove", "two", "--unmerged", "--repo", repo]);

    assert.deepEqual([output, code], [`removed ${join(root, "two")} (branch two stays)`, 0]);
  });

  it("prints the listing as JSON", async () => {
    const old = new Date(Date.now() - 3 * 24 * 60 * 60_000);
    for (const file of ["HEAD", "logs/HEAD"]) await utimes(join(repo, ".git/worktrees/one", file), old, old);

    const { output } = await worktreesCommand(["--json", "--repo", repo]);

    const states = JSON.parse(output).worktrees.map((tree: { branch: string; state: string }) => [tree.branch, tree.state]);
    assert.deepEqual(states, [["one", "finished"], ["two", "recent"]]);
  });

  it("refuses remove without a name and an argument it does not know", async () => {
    await assert.rejects(worktreesCommand(["remove", "--repo", repo]), /names at least one worktree/);
    await assert.rejects(worktreesCommand(["prune", "--repo", repo]), /unknown argument "prune"/);
    await assert.rejects(worktreesCommand(["remove", "one", "--force", "--repo", repo]), /unknown argument "--force"/);
  });

  it("is a command of the CLI", async () => {
    assert.equal(await cli(["worktrees", "remove", "one", "--repo", repo]), 0);
    assert.equal(await exists(join(root, "one")), false);
  });
});
