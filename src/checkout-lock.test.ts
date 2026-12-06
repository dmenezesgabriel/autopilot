import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { acquireCheckoutLock } from "./checkout-lock.ts";
import { gitDirOf } from "./git-probe.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

describe("acquireCheckoutLock", () => {
  let root = "";
  let repo = "";

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "checkout-lock-"));
    repo = join(root, "repo");
    execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" });
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "user.name", "Test");
    await writeFile(join(repo, "README.md"), "hello\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "init");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("locks inside .git without dirtying the working tree and blocks a second loop with a different runDir", async () => {
    const first = await acquireCheckoutLock(repo, join(root, "run-a"), 111, () => true);
    assert.ok(first.path !== null && first.path.endsWith("/.git/autopilot.lock"));
    assert.equal(git(repo, "status", "--porcelain"), "");

    await assert.rejects(
      acquireCheckoutLock(repo, join(root, "run-b"), 222, () => true),
      /pid 111.*run-a/,
    );

    await first.release();
    await assert.rejects(access(first.path));
  });

  it("allows an independent loop on a separate git worktree of the same repository", async () => {
    const worktree = join(root, "wt-1");
    git(repo, "-c", "branch.autoSetupMerge=false", "worktree", "add", "-b", "branch-1", worktree, "main");

    const mainLock = await acquireCheckoutLock(repo, join(root, "run-main"), 111, () => true);
    const wtLock = await acquireCheckoutLock(worktree, join(root, "run-wt"), 222, () => true);

    assert.notEqual(mainLock.path, wtLock.path);
    assert.ok(wtLock.path?.includes("/.git/worktrees/"));

    await mainLock.release();
    await wtLock.release();
  });

  it("reclaims a stale lock whose holder pid is dead, and never releases a lock owned by another pid", async () => {
    const stale = await acquireCheckoutLock(repo, join(root, "run-old"), 111, () => true);
    const fresh = await acquireCheckoutLock(repo, join(root, "run-new"), 222, (pid) => pid === 222);

    assert.equal(stale.path, fresh.path);
    // Releasing the stale handle must NOT remove fresh's lock!
    await stale.release();
    assert.ok(fresh.path !== null);
    await access(fresh.path);

    await fresh.release();
    await assert.rejects(access(fresh.path));
  });

  it("returns a no-op handle for a non-git directory", async () => {
    const plain = join(root, "not-a-repo");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(plain);

    assert.equal(await gitDirOf(plain), null);
    const lock = await acquireCheckoutLock(plain, join(root, "run"), 111, () => true);
    assert.equal(lock.path, null);
    await lock.release();
  });
});
