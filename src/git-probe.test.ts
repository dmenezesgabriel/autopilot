import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { after, before, describe, it } from "node:test";
import { GitCli, paragraphsAfterSubject } from "./git-probe.ts";

const run = promisify(execFile);

/** A throwaway repository with a root commit, to which each test adds commits by message. */
class ScratchRepo {
  constructor(readonly dir: string) {}

  static async create(): Promise<ScratchRepo> {
    const repo = new ScratchRepo(await mkdtemp(join(tmpdir(), "git-probe-")));
    await repo.git("init", "-q");
    await repo.commit("root");
    return repo;
  }

  async git(...args: string[]): Promise<string> {
    return (await run("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: this.dir })).stdout.trim();
  }

  async commit(message: string): Promise<string> {
    await this.git("commit", "-q", "--allow-empty", "--cleanup=verbatim", "-m", message);
    return this.git("rev-parse", "HEAD");
  }

  /** The `Order-Done` values of the commit `message` makes, as the loop reads them. */
  async orderValues(message: string): Promise<string[]> {
    const before = await this.git("rev-parse", "HEAD");
    const after = await this.commit(message);
    return (await new GitCli(this.dir).trailerValues(before, after, "Order-Done")).map((found) => found.value);
  }
}

describe("GitCli.countCommits", () => {
  let repo: ScratchRepo;
  before(async () => {
    repo = await ScratchRepo.create();
  });
  after(async () => rm(repo.dir, { recursive: true, force: true }));

  it("answers every range as `git rev-list --count --no-merges` does, across a merge", async () => {
    const root = await repo.git("rev-parse", "HEAD");
    const main = await repo.commit("on main");
    await repo.git("checkout", "-q", "-b", "side", root);
    const side = await repo.commit("on side");
    await repo.git("merge", "-q", "--no-ff", "-m", "merge", main);
    const merged = await repo.commit("after the merge");
    const ranges = [[root, merged], [main, merged], [side, merged], [merged, root], [side, main]].map(([from = "", to = ""]) => ({ from, to }));

    const expected = await Promise.all(ranges.map(async ({ from, to }) => Number(await repo.git("rev-list", "--count", "--no-merges", `${from}..${to}`))));

    assert.deepEqual(expected, [3, 2, 2, 0, 1]);
    assert.deepEqual(await new GitCli(repo.dir).countCommits(ranges), expected);
  });

  it("is null for a range git no longer has, and still counts the others", async () => {
    const from = await repo.git("rev-parse", "HEAD");
    const to = await repo.commit("ship");

    assert.deepEqual(await new GitCli(repo.dir).countCommits([{ from: "0".repeat(39) + "1", to }, { from, to }, { from, to: from }]), [null, 1, 0]);
  });

  it("asks git nothing when every range is empty", async () => {
    assert.deepEqual(await new GitCli("/nonexistent").countCommits([{ from: "a", to: "a" }]), [0]);
  });
});

describe("GitCli.trailerValues", () => {
  let repo: ScratchRepo;
  before(async () => {
    repo = await ScratchRepo.create();
  });
  after(async () => rm(repo.dir, { recursive: true, force: true }));

  it("reads the trailer in the last paragraph, as git's own %(trailers) does", async () => {
    assert.deepEqual(await repo.orderValues("ship R-1\n\nDEF-201 fixed.\n\nOrder-Done: 1\n"), ["1"]);
  });

  it("reads it when a harness appended its own paragraphs after it", async () => {
    const message = "ship R-1\n\nOrder-Done: 2\n\nGenerated with [Devin](https://devin.ai)\n\nCo-Authored-By: Devin <bot@example.com>\n";
    assert.deepEqual(await repo.orderValues(message), ["2"]);
  });

  it("joins every value of the key, in any case, from every trailer block", async () => {
    assert.deepEqual(await repo.orderValues("ship\n\norder-done: 3\n\nOrder-Done: 4, 5\nCo-Authored-By: X <x@y>\n"), ["3,4, 5"]);
  });

  it("leaves out what git does not read as a trailer: a mention in prose, an indented line, a line inside body text", async () => {
    const message = "ship\n\nThe trailer Order-Done: 6 closes it.\n\n  Order-Done: 7\n\nthe gate is green.\nOrder-Done: 8\n";
    assert.deepEqual(await repo.orderValues(message), []);
  });

  it("never reads the subject as a trailer", async () => {
    assert.deepEqual(await repo.orderValues("Order-Done: 9\n"), []);
  });

  it("keeps commits apart whatever bytes a message holds, and lists them oldest first", async () => {
    const from = await repo.git("rev-parse", "HEAD");
    const first = await repo.commit("ship\n\nbinary \x01 noise\n\nOrder-Done: 10\n");
    const second = await repo.commit("ship again\n\nOrder-Done: 11\n");
    assert.deepEqual(await new GitCli(repo.dir).trailerValues(from, second, "Order-Done"), [
      { commit: first, value: "10" },
      { commit: second, value: "11" },
    ]);
  });

  it("reads `Key: value` whatever separators the user configured for git", async () => {
    await repo.git("config", "trailer.separators", "#");
    try {
      assert.deepEqual(await repo.orderValues("ship\n\nOrder-Done: 12\n"), ["12"]);
    } finally {
      await repo.git("config", "--unset", "trailer.separators");
    }
  });
});

describe("GitCli.commitSubjects", () => {
  let repo: ScratchRepo;
  before(async () => {
    repo = await ScratchRepo.create();
  });
  after(async () => rm(repo.dir, { recursive: true, force: true }));

  it("returns non-merge short hashes and subjects newest first, and [] when unchanged", async () => {
    const start = await repo.git("rev-parse", "HEAD");
    assert.deepEqual(await new GitCli(repo.dir).commitSubjects(start, start), []);

    const firstHash = (await repo.commit("feat: first \"quoted\" change")).slice(0, 7);
    await repo.git("checkout", "-q", "-b", "side");
    const sideHash = (await repo.commit("fix: side branch work")).slice(0, 7);
    await repo.git("checkout", "-q", "-");
    const mainHash = (await repo.commit("docs: main line note")).slice(0, 7);
    await repo.git("merge", "-q", "--no-ff", "side", "-m", "merge side");
    const end = await repo.git("rev-parse", "HEAD");

    const found = await new GitCli(repo.dir).commitSubjects(start, end);
    assert.equal(found.length, 3);
    assert.deepEqual(found.map((c) => c.subject), [
      "docs: main line note",
      "fix: side branch work",
      "feat: first \"quoted\" change",
    ]);
    assert.deepEqual(new Set(found.map((c) => c.hash.slice(0, 7))), new Set([firstHash, sideHash, mainHash]));
  });
});

describe("paragraphsAfterSubject", () => {
  it("splits on lines of only spaces, tabs or carriage returns, and drops the subject", () => {
    assert.deepEqual(paragraphsAfterSubject("ship\nmore subject\n\nbody\n \t\r\nOrder-Done: 2\n\n\n"), ["body", "Order-Done: 2"]);
  });

  it("has nothing after a subject alone", () => {
    assert.deepEqual(paragraphsAfterSubject("ship\n"), []);
  });
});
