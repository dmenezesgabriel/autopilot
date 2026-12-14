import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { captureFirstLine, checkCommand, parseFileCommands, runCommand } from "./command-runner.ts";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "runner-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const context = () => ({ repoRoot: dir, runDir: join(dir, ".run") });
const EVENT = { type: "iteration_done", head: "abc" };

describe("runCommand", () => {
  it("passes the event as JSON on stdin and in the environment, and runs in the repository", async () => {
    const script = join(dir, "record.cjs");
    await writeFile(script, `
      let stdin = "";
      process.stdin.on("data", (chunk) => { stdin += chunk; });
      process.stdin.on("end", () => require("fs").writeFileSync("seen.json", JSON.stringify({
        stdin: JSON.parse(stdin), env: JSON.parse(process.env.AUTOPILOT_EVENT), type: process.env.AUTOPILOT_EVENT_TYPE,
        repo: process.env.AUTOPILOT_REPO, run: process.env.AUTOPILOT_RUN_DIR, cwd: process.cwd() })));
    `);

    await runCommand([process.execPath, script], EVENT, 10_000, context());

    const seen = JSON.parse(await readFile(join(dir, "seen.json"), "utf8"));
    assert.deepEqual(seen.stdin, EVENT);
    assert.deepEqual(seen.env, EVENT);
    assert.equal(seen.type, "iteration_done");
    assert.equal(seen.repo, dir);
    assert.equal(seen.run, join(dir, ".run"));
    assert.equal(await import("node:fs").then((fs) => fs.realpathSync(seen.cwd)), await import("node:fs").then((fs) => fs.realpathSync(dir)));
  });

  it("runs a string under a shell", async () => {
    await runCommand('echo "$AUTOPILOT_EVENT_TYPE" > out.txt', EVENT, 10_000, context());

    assert.equal((await readFile(join(dir, "out.txt"), "utf8")).trim(), "iteration_done");
  });

  it("rejects with the exit status and the end of stderr when the command fails", async () => {
    await assert.rejects(
      () => runCommand([process.execPath, "-e", 'console.error("no such channel"); process.exit(3)'], EVENT, 10_000, context()),
      /ended with exit 3: no such channel/,
    );
  });

  it("rejects when the program does not exist", async () => {
    await assert.rejects(() => runCommand(["definitely-not-a-program-xyz"], EVENT, 10_000, context()), /could not start definitely-not-a-program-xyz/);
  });

  it("kills a command that outlives its timeout", async () => {
    await assert.rejects(
      () => runCommand([process.execPath, "-e", "setTimeout(() => {}, 30000)"], EVENT, 200, context()),
      /timed out after 0\.2s and was killed/,
    );
  });
});

describe("captureFirstLine", () => {
  it("refuses an empty command list, naming it, instead of spawning nothing", async () => {
    await assert.rejects(captureFirstLine([], dir, 10_000), /a command needs a program to run, got \[\]/);
  });

  it("gives a command that reads its stdin an empty one, so it ends instead of waiting", async () => {
    assert.equal(await captureFirstLine("cat; echo done", dir, 10_000), "done");
  });

  it("returns the first line the command printed, trimmed", async () => {
    assert.equal(await captureFirstLine('printf "  TASK-7  \\nTASK-8\\n"', dir, 10_000), "TASK-7");
  });

  it("returns null when the command prints nothing, which means no row is left", async () => {
    assert.equal(await captureFirstLine("true", dir, 10_000), null);
  });

  it("runs in the repository and takes an argument list without a shell", async () => {
    await writeFile(join(dir, "NEXT"), "R-1\n");

    assert.equal(await captureFirstLine(["cat", "NEXT"], dir, 10_000), "R-1");
  });

  it("fails when the command fails, rather than reading a broken command as an empty backlog", async () => {
    await assert.rejects(() => captureFirstLine("echo boom >&2; exit 4", dir, 10_000), /ended with exit 4: boom/);
  });
});

describe("a command's time limit", () => {
  it("ends a shell command together with the child it started, at the limit and not when the child finishes", async () => {
    const started = Date.now();

    await assert.rejects(() => captureFirstLine("sleep 10; echo late", dir, 300), /timed out after 0\.3s and was killed/);

    assert.ok(Date.now() - started < 4_000, `took ${Date.now() - started} ms for a 300 ms limit`);
  });

  it("does the same for an action's command", async () => {
    const started = Date.now();

    await assert.rejects(() => runCommand("sleep 10", EVENT, 300, context()), /timed out after 0\.3s and was killed/);

    assert.ok(Date.now() - started < 4_000, `took ${Date.now() - started} ms for a 300 ms limit`);
  });

  it("names the limit in the failure, so a waiting loop's journal says why it waits", async () => {
    await assert.rejects(() => captureFirstLine(["sleep", "10"], dir, 200), /sleep timed out after 0\.2s and was killed/);
  });
});

describe("checkCommand", () => {
  const exiting = (code: number, out: string): string[] => [process.execPath, "-e", `process.stdout.write(${JSON.stringify(out)}); process.exit(${code})`];

  it("passes with nothing to report when the check exits 0", async () => {
    assert.equal(await checkCommand(exiting(0, "all conditions met\n"), EVENT, 10_000, context()), null);
  });

  it("returns what the check printed, trimmed, when it exits 1: its findings", async () => {
    assert.equal(await checkCommand(exiting(1, "\n2 unmet: see reviews/abc.md\n"), EVENT, 10_000, context()), "2 unmet: see reviews/abc.md");
  });

  it("keeps only the end of long findings, since they go into the journal", async () => {
    const findings = await checkCommand(exiting(1, "x".repeat(5_000) + "END"), EVENT, 10_000, context());

    assert.equal(findings?.length, 2_000);
    assert.ok(findings?.endsWith("END"));
  });

  it("names findings it was not given, so an empty exit 1 still wakes someone with a reason", async () => {
    assert.equal(await checkCommand(exiting(1, ""), EVENT, 10_000, context()), "the check exited 1 and printed nothing");
  });

  it("rejects any other exit, a missing program or the timeout: the check itself broke", async () => {
    await assert.rejects(() => checkCommand(exiting(2, "usage"), EVENT, 10_000, context()), /ended with exit 2/);
    await assert.rejects(() => checkCommand(["definitely-not-a-program-xyz"], EVENT, 10_000, context()), /could not start/);
    await assert.rejects(() => checkCommand("sleep 10", EVENT, 300, context()), /timed out after 0\.3s/);
  });
});

describe("hardened command runner (SIGTERM grace, leaked-FD guard, bounded capture, file commands)", () => {
  it("sends SIGTERM before SIGKILL on timeout so cleanup traps can remove temp artifacts", async () => {
    const marker = join(dir, "temp-clone.marker");
    const cmd = `touch "${marker}"; trap 'rm -f "${marker}"; exit 143' TERM; sleep 10 & wait $!`;

    await assert.rejects(
      () => runCommand(cmd, EVENT, 400, { ...context(), killGraceMs: 1_000 }),
      /timed out after 0\.4s and was killed/,
    );
    assert.equal(existsSync(marker), false, "SIGTERM trap should have cleaned up temp artifact before SIGKILL");
  });

  it("unblocks after fdGraceMs when a child exits 0 but a background descendant keeps stdout open", async () => {
    const started = Date.now();
    await runCommand("(sleep 10 &) ; echo done ; exit 0", EVENT, 5_000, { ...context(), fdGraceMs: 250 });

    assert.ok(Date.now() - started < 2_500, `leaked-FD hook should not hang until 5s timeout (took ${Date.now() - started}ms)`);
  });

  it("caps retained stdout/stderr while still preserving findings tail and captureFirstLine head", async () => {
    const findings = await checkCommand(
      [process.execPath, "-e", 'process.stdout.write("a".repeat(256 * 1024) + "TAIL_OK"); process.exitCode = 1'],
      EVENT,
      10_000,
      context(),
    );
    assert.ok(findings?.endsWith("TAIL_OK"));
    assert.equal(findings?.length, 2_000);

    const first = await captureFirstLine(
      [process.execPath, "-e", 'process.stdout.write("ROW-1\\n" + "b".repeat(256 * 1024))'],
      dir,
      10_000,
    );
    assert.equal(first, "ROW-1");
  });

  it("reads AUTOPILOT_ENV and AUTOPILOT_OUTPUT file commands (including heredocs) and blocks dangerous env injection", async () => {
    const parsed = parseFileCommands(
      [
        "FOO=bar",
        "NODE_OPTIONS=--require=/tmp/evil.js",
        "LD_PRELOAD=/tmp/evil.so",
        "MSG<<EOF",
        "line 1",
        "line 2",
        "EOF",
      ].join("\n"),
      true,
    );
    assert.deepEqual(parsed, { FOO: "bar", MSG: "line 1\nline 2" });

    const sideEffects = await runCommand(
      'echo "NEXT_ENV=hello" >> "$AUTOPILOT_ENV"; printf "SUMMARY<<END\\nmulti\\nline\\nEND\\n" >> "$AUTOPILOT_OUTPUT"; printf "SCRATCH=%s\\n" "$AUTOPILOT_SCRATCH" >> "$AUTOPILOT_OUTPUT"',
      { ...EVENT, row: "R-7" },
      10_000,
      { ...context(), env: { EXTRA_FLAG: "yes" } },
    );
    assert.deepEqual(sideEffects.env, { NEXT_ENV: "hello" });
    assert.deepEqual(sideEffects.outputs, { SUMMARY: "multi\nline", SCRATCH: join(dir, ".run", "scratch") });
  });
});
