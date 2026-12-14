import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { prepareSessionScratch, scratchDirFor } from "./session-scratch.ts";

let runDir = "";

beforeEach(async () => {
  runDir = await mkdtemp(join(tmpdir(), "session-scratch-"));
});

afterEach(async () => {
  await rm(runDir, { recursive: true, force: true });
});

describe("prepareSessionScratch", () => {
  it("creates a private scratch directory inside runDir when absent", async () => {
    const dir = await prepareSessionScratch(runDir);

    assert.equal(dir, scratchDirFor(runDir));
    const info = await stat(dir);
    assert.equal(info.isDirectory(), true);
    assert.equal(info.mode & 0o077, 0);
    assert.deepEqual(await readdir(dir), []);
  });

  it("wipes stale files left by a previous session before recreating the directory", async () => {
    const first = await prepareSessionScratch(runDir);
    await writeFile(join(first, "stale-capture.png"), "old-bytes");

    const second = await prepareSessionScratch(runDir);

    assert.equal(second, first);
    assert.deepEqual(await readdir(second), []);
  });
});
