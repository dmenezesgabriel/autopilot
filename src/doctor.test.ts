import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { formatDoctorReport, runDoctor } from "./doctor.ts";

describe("runDoctor", () => {
  let repo = "";

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "doctor-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    await mkdir(join(repo, "docs"), { recursive: true });
    await writeFile(join(repo, ".gitignore"), ".autopilot-run/\n");
    await writeFile(join(repo, "docs/backlog.md"), "| ID | State |\n| --- | --- |\n| R-1 | open ← next |\n");
    await writeFile(
      join(repo, "autopilot.yaml"),
      `version: 1\nharness: claude\nharnesses:\n  claude: { command: ${JSON.stringify(process.execPath)} }\npreflight: { min_free_gb: 0 }\n`,
    );
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it("passes every check on a healthy repository with executable harness, ignored run_dir, and readable backlog", async () => {
    const report = await runDoctor(repo);

    assert.equal(report.ok, true, formatDoctorReport(report));
    assert.deepEqual(
      report.checks.map((c) => [c.name, c.status]),
      [
        ["workflow", "ok"],
        ["git", "ok"],
        ["harness", "ok"],
        ["disk", "ok"],
        ["worktrees", "ok"],
        ["gitignore", "ok"],
        ["backlog", "ok"],
        ["loop", "ok"],
      ],
    );
    assert.match(formatDoctorReport(report), /autopilot doctor: ok/);
    assert.match(formatDoctorReport(report), /next row: R-1/);
  });

  it("warns about a finished worktree without failing", async () => {
    const linked = `${repo}-linked`;
    execFileSync("git", ["worktree", "add", "-q", "-b", "done", linked], { cwd: repo });
    try {
      const old = new Date(Date.now() - 3 * 24 * 60 * 60_000);
      const gitDir = join(repo, ".git/worktrees", basename(linked));
      for (const file of ["HEAD", "logs/HEAD"]) await utimes(join(gitDir, file), old, old);

      const report = await runDoctor(repo);

      const check = report.checks.find((c) => c.name === "worktrees");
      assert.deepEqual([report.ok, check?.status], [true, "warn"]);
      assert.match(String(check?.detail), /^1 linked, 1 finished: `autopilot worktrees`/);
    } finally {
      await rm(linked, { recursive: true, force: true });
    }
  });

  it("fails on missing harness executable and warns when run_dir is not ignored by git", async () => {
    await writeFile(join(repo, ".gitignore"), "");
    await writeFile(
      join(repo, "autopilot.yaml"),
      "version: 1\nharness: devin\nharnesses:\n  devin: { command: definitely-not-installed-xyz }\npreflight: { min_free_gb: 0 }\n",
    );

    const report = await runDoctor(repo);

    assert.equal(report.ok, false);
    assert.equal(report.checks.find((c) => c.name === "harness")?.status, "fail");
    assert.equal(report.checks.find((c) => c.name === "gitignore")?.status, "warn");
  });

  it("reports workflow parse errors without crashing the remaining checks", async () => {
    await writeFile(join(repo, "autopilot.yaml"), "version: 1\nbogus_key: 1\n");

    const report = await runDoctor(repo);

    assert.equal(report.ok, false);
    assert.equal(report.checks.find((c) => c.name === "workflow")?.status, "fail");
    assert.equal(report.checks.find((c) => c.name === "git")?.status, "ok");
  });
});
