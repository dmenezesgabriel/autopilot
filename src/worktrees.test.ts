import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { exclusiveBytes, inspectWorktrees, removeWorktree, type Accepted, type HostFacts, type LinkedWorktree } from "./worktrees.ts";

const DAY_MS = 24 * 60 * 60_000;
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

describe("linked worktrees", () => {
  let root = "";
  let repo = "";

  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const commit = async (cwd: string, file: string, text: string): Promise<void> => {
    await writeFile(join(cwd, file), text);
    git(cwd, "add", file);
    git(cwd, "commit", "-q", "-m", `write ${file}`);
  };
  const addWorktree = (name: string, ...args: string[]): string => {
    const path = join(root, name);
    git(repo, "worktree", "add", "-q", ...(args.length > 0 ? args : ["-b", name]), path);
    return path;
  };
  /** Two days on, so a worktree a test just made counts as idle, with no process on the host. */
  const later = (facts: Partial<HostFacts> = {}): HostFacts => ({ nowMs: Date.now() + 2 * DAY_MS, processes: [], ...facts });
  const inspectOne = async (path: string, facts = later(), accepted: Accepted = {}): Promise<LinkedWorktree> => {
    const found = (await inspectWorktrees(repo, facts, accepted)).find((tree) => tree.path === path);
    assert.ok(found, `no worktree ${path}`);
    return found;
  };

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "worktrees-")));
    repo = join(root, "repo");
    git(root, "init", "-q", "-b", "main", repo);
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    await writeFile(join(repo, ".gitignore"), "node_modules/\n.cache/\n*.grf\n");
    await commit(repo, "a.txt", "one\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "ignore");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("calls a worktree finished when its commits are on the main branch and it holds nothing else", async () => {
    const path = addWorktree("done");
    await commit(path, "b.txt", "two\n");
    git(repo, "merge", "-q", "--ff-only", "done");

    const tree = await inspectOne(path);

    assert.deepEqual([tree.state, tree.keep], ["finished", []]);
  });

  it("does not list the main checkout", async () => {
    assert.deepEqual(await inspectWorktrees(repo, later()), []);
  });

  it("counts a squash-merged branch as merged, though none of its commits are on main", async () => {
    const path = addWorktree("squashed");
    await commit(path, "b.txt", "two\n");
    await commit(path, "c.txt", "three\n");
    git(repo, "merge", "-q", "--squash", "squashed");
    git(repo, "commit", "-q", "-m", "squash");
    await commit(repo, "d.txt", "main moved on\n");

    assert.equal((await inspectOne(path)).state, "finished");
  });

  it("keeps a worktree whose commits are not on main, and says how many", async () => {
    const path = addWorktree("ahead");
    await commit(path, "b.txt", "two\n");

    const tree = await inspectOne(path);

    assert.deepEqual([tree.state, tree.keep], ["kept", ["1 commit not on main"]]);
  });

  it("keeps a detached worktree whose content is on main but whose commits no branch holds", async () => {
    const path = addWorktree("loose", "--detach");
    await commit(path, "b.txt", "two\n");
    await commit(repo, "c.txt", "main moved on\n");
    await commit(repo, "b.txt", "two\n");

    assert.deepEqual((await inspectOne(path)).keep, ["1 commit not on main"]);
  });

  it("keeps uncommitted edits and untracked files", async () => {
    const path = addWorktree("dirty");
    await writeFile(join(path, "a.txt"), "edited\n");
    await writeFile(join(path, "new.txt"), "new\n");

    assert.deepEqual((await inspectOne(path)).keep, ["uncommitted changes: a.txt, new.txt"]);
  });

  it("keeps ignored files that git would delete without a word, but not dependencies that an install restores", async () => {
    const path = addWorktree("evidence");
    await mkdir(join(path, "node_modules/x"), { recursive: true });
    await writeFile(join(path, "node_modules/x/index.js"), "");
    assert.equal((await inspectOne(path)).state, "finished");

    await mkdir(join(path, ".cache"));
    await writeFile(join(path, ".cache/screenshot.png"), "png");
    await writeFile(join(path, "data.grf"), "only copy");

    assert.deepEqual((await inspectOne(path)).keep, ["ignored files: .cache/, data.grf"]);
    assert.deepEqual((await inspectOne(path, later(), { discard: [".cache"] })).keep, ["ignored files: data.grf"]);
    assert.deepEqual((await inspectOne(path, later(), { discard: [".cache/", "data.grf"] })).keep, []);
  });

  it("lets an ignored build directory go, but keeps an ignored file that only sits in or is named like one", async () => {
    await commit(repo, ".gitignore", "build/\n*.secret\ntarget\n");
    const path = addWorktree("built");
    await mkdir(join(path, "app/build"), { recursive: true });
    await writeFile(join(path, "app/build/app.js"), "generated");
    assert.deepEqual((await inspectOne(path)).keep, []);

    await mkdir(join(path, "dist"));
    await writeFile(join(path, "dist/key.secret"), "only copy");
    await writeFile(join(path, "target"), "only copy");

    assert.deepEqual((await inspectOne(path)).keep, ["ignored files: dist/key.secret, target"]);
  });

  it("lets a tool cache go when git lists its files one by one", async () => {
    await commit(repo, ".gitignore", "*.pyc\n");
    const path = addWorktree("cached");
    await mkdir(join(path, "src/__pycache__"), { recursive: true });
    await writeFile(join(path, "src/__pycache__/a.pyc"), "");

    assert.deepEqual((await inspectOne(path)).keep, []);
  });

  it("keeps an edit that git status was told not to show", async () => {
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      const path = addWorktree(`hidden${flag}`);
      git(path, "update-index", flag, "a.txt");
      await writeFile(join(path, "a.txt"), "edited\n");

      assert.deepEqual((await inspectOne(path)).keep, ["files hidden from git status: a.txt"]);
    }
  });

  it("does not take the files a sparse checkout leaves out for hidden edits", async () => {
    await mkdir(join(repo, "docs"));
    await commit(repo, "docs/b.txt", "two\n");
    const path = addWorktree("sparse");
    git(path, "sparse-checkout", "set", "--no-cone", "/a.txt");

    assert.equal(await exists(join(path, "docs/b.txt")), false);
    assert.deepEqual((await inspectOne(path)).keep, []);
  });

  it("sees untracked files whatever the user's git config hides", async () => {
    const path = addWorktree("quiet");
    git(repo, "config", "status.showUntrackedFiles", "no");
    await writeFile(join(path, "new.txt"), "new\n");

    assert.deepEqual((await inspectOne(path)).keep, ["uncommitted changes: new.txt"]);
  });

  it("keeps a worktree in the middle of a bisect or a rebase, though its tree is clean", async () => {
    await commit(repo, "b.txt", "two\n");
    const bisected = addWorktree("bisected");
    git(bisected, "bisect", "start");
    const rebased = addWorktree("rebased");
    git(rebased, "-c", "sequence.editor=echo break >", "rebase", "-q", "-i", "HEAD~1");

    assert.deepEqual((await inspectOne(bisected)).keep, ["git bisect in progress"]);
    assert.deepEqual((await inspectOne(rebased)).keep, ["git rebase in progress"]);
  });

  it("does not keep an ignored file the main checkout has the same copy of, but keeps one that differs", async () => {
    const path = addWorktree("copied");
    for (const checkout of [repo, path]) await writeFile(join(checkout, "local.grf"), "same");
    assert.deepEqual((await inspectOne(path)).keep, []);

    await writeFile(join(path, "local.grf"), "diff");

    assert.deepEqual((await inspectOne(path)).keep, ["ignored files: local.grf"]);
  });

  it("keeps a worktree a process works in, and not one whose name merely starts the same", async () => {
    const path = addWorktree("busy");
    const inside = { pid: 42, cwd: join(path, "src"), cmdline: "node server.js\n --port 1" };
    const beside = { pid: 43, cwd: `${path}-2`, cmdline: "vim" };

    assert.deepEqual((await inspectOne(path, later({ processes: [inside, beside] }))).keep, ["in use by pid 42 (node server.js --port 1)"]);
    assert.match((await inspectOne(path, later({ processes: [inside, inside, inside] }))).keep.join(), /^in use by pid 42 .* and 2 more$/);
    assert.deepEqual((await inspectOne(path, later({ processes: [beside] }))).keep, []);
  });

  it("keeps a worktree locked with git worktree lock", async () => {
    const path = addWorktree("standing");
    git(repo, "worktree", "lock", "--reason", "worker checkout", path);

    assert.deepEqual((await inspectOne(path)).keep, ["locked: worker checkout"]);
  });

  it("calls a merged worktree recent for a day, since a helper that has just started looks the same", async () => {
    const path = addWorktree("fresh");

    assert.equal((await inspectOne(path, later({ nowMs: Date.now() + DAY_MS / 2 }))).state, "recent");
  });

  it("reports a worktree whose directory is gone", async () => {
    const path = addWorktree("gone");
    await rm(path, { recursive: true });

    assert.equal((await inspectOne(path)).state, "missing");
  });

  it("removes a finished worktree and keeps its branch", async () => {
    const path = addWorktree("done");

    await removeWorktree(repo, "done", later());

    assert.equal(await exists(path), false);
    assert.equal(git(repo, "branch", "--list", "done", "--format=%(refname:short)"), "done");
  });

  it("removes a worktree with unmerged commits only when the caller accepts it, and only if a branch holds them", async () => {
    const held = addWorktree("ahead");
    const loose = addWorktree("loose", "--detach");
    for (const path of [held, loose]) await commit(path, "b.txt", `${path}\n`);

    await assert.rejects(removeWorktree(repo, "ahead", later()), /1 commit not on main/);
    await assert.rejects(removeWorktree(repo, "loose", later(), { unmerged: true }), /1 commit not on main/);
    await removeWorktree(repo, "ahead", later(), { unmerged: true });

    assert.deepEqual([await exists(held), await exists(loose)], [false, true]);
    assert.equal(git(repo, "log", "-1", "--format=%s", "ahead"), "write b.txt");
  });

  it("unlinks a dependency symlink without touching what it points at", async () => {
    await mkdir(join(repo, "node_modules"));
    await writeFile(join(repo, "node_modules/dep.js"), "shared");
    const path = addWorktree("linked");
    await symlink(join(repo, "node_modules"), join(path, "node_modules"));

    await removeWorktree(repo, "linked", later());

    assert.equal(await exists(path), false);
    assert.equal(await exists(join(repo, "node_modules/dep.js")), true);
  });

  it("keeps an untracked symlink that no install makes, as git itself does", async () => {
    const path = addWorktree("pointer");
    await symlink("/no/such/target", join(path, "notes"));

    await assert.rejects(removeWorktree(repo, "pointer", later()), /uncommitted changes: notes/);
  });

  it("refuses to remove a kept worktree and says why, leaving it as it was", async () => {
    const path = addWorktree("evidence");
    await writeFile(join(path, "data.grf"), "only copy");

    await assert.rejects(removeWorktree(repo, "evidence", later()), /evidence is kept: ignored files: data\.grf/);
    assert.equal(await exists(join(path, "data.grf")), true);
  });

  it("refuses the main checkout and an unknown name, naming what exists", async () => {
    addWorktree("done");

    await assert.rejects(removeWorktree(repo, "repo", later()), /no linked worktree "repo".*done/);
  });
});

describe("exclusiveBytes", () => {
  it("leaves out a file another directory still links to, since deleting this copy frees nothing", async () => {
    const root = await mkdtemp(join(tmpdir(), "bytes-"));
    try {
      await mkdir(join(root, "store"));
      await mkdir(join(root, "tree/sub"), { recursive: true });
      await writeFile(join(root, "store/shared"), Buffer.alloc(1 << 20, 1));
      await link(join(root, "store/shared"), join(root, "tree/shared"));
      const before = await exclusiveBytes(join(root, "tree"));
      await writeFile(join(root, "tree/sub/own"), Buffer.alloc(1 << 20, 1));

      assert.deepEqual([before, await exclusiveBytes(join(root, "tree"))], [0, 1 << 20]);
      assert.equal(await exclusiveBytes(join(root, "absent")), null);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
