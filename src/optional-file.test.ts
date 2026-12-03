import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { listDirIfPresent, readTextIfPresent } from "./optional-file.ts";
import { RunDir } from "./run-dir.ts";

let dir = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "optional-file-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("readTextIfPresent", () => {
  it("reads a file that exists", async () => {
    await writeFile(join(dir, "a.txt"), "hi");
    assert.equal(await readTextIfPresent(join(dir, "a.txt")), "hi");
  });

  it("is null for a file that does not exist", async () => {
    assert.equal(await readTextIfPresent(join(dir, "missing.txt")), null);
  });

  it("throws for a path that exists but cannot be read as a file", async () => {
    await mkdir(join(dir, "a-directory"));
    await assert.rejects(readTextIfPresent(join(dir, "a-directory")), { code: "EISDIR" });
  });
});

describe("listDirIfPresent", () => {
  it("lists a directory, and is empty for one that does not exist", async () => {
    await writeFile(join(dir, "1.json"), "{}");
    assert.deepEqual(await listDirIfPresent(dir), ["1.json"]);
    assert.deepEqual(await listDirIfPresent(join(dir, "missing")), []);
  });

  it("throws for a path that is a file", async () => {
    await writeFile(join(dir, "a.txt"), "hi");
    await assert.rejects(listDirIfPresent(join(dir, "a.txt")), { code: "ENOTDIR" });
  });
});

describe("a run directory whose files cannot be read", () => {
  // events.jsonl, choice.json, rotation.json and loop.pid read as absent on any error, so an unreadable
  // journal looked like a loop that never ran and an unreadable lock like no loop holding it.
  it("says so instead of reading as a fresh run directory", async () => {
    for (const name of ["events.jsonl", "choice.json", "rotation.json", "loop.pid"]) await mkdir(join(dir, name));
    const runDir = new RunDir(dir);
    await assert.rejects(runDir.readEvents(), { code: "EISDIR" });
    await assert.rejects(runDir.readChoice(), { code: "EISDIR" });
    await assert.rejects(runDir.readRotation(), { code: "EISDIR" });
    await assert.rejects(runDir.lockHolder(), { code: "EISDIR" });
  });
});
