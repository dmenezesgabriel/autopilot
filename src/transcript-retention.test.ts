import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import { compressOldTranscripts } from "./transcript-retention.ts";

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "retention-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("compressOldTranscripts", () => {
  it("keeps the newest N small raw transcripts and gzips older ones losslessly, leaving other files untouched", async () => {
    const names = [
      "acp-2026-12-01T00-00-00.000Z.jsonl",
      "acp-2026-12-02T00-00-00.000Z.jsonl",
      "acp-2026-12-03T00-00-00.000Z.jsonl",
      "acp-2026-12-04T00-00-00.000Z.jsonl",
    ];
    for (const name of names) {
      await writeFile(join(dir, name), `payload-for-${name}\n`.repeat(50));
    }
    await writeFile(join(dir, "events.jsonl"), '{"type":"loop_started"}\n');
    await writeFile(join(dir, "acp-2026-11-30T00-00-00.000Z.jsonl.gz"), "already-gz");

    const compressed = await compressOldTranscripts(dir, 2);

    assert.equal(compressed, 2);
    const files = (await readdir(dir)).sort();
    assert.deepEqual(files, [
      "acp-2026-11-30T00-00-00.000Z.jsonl.gz",
      "acp-2026-12-01T00-00-00.000Z.jsonl.gz",
      "acp-2026-12-02T00-00-00.000Z.jsonl.gz",
      "acp-2026-12-03T00-00-00.000Z.jsonl",
      "acp-2026-12-04T00-00-00.000Z.jsonl",
      "events.jsonl",
    ]);
    const restored = gunzipSync(await readFile(join(dir, "acp-2026-12-01T00-00-00.000Z.jsonl.gz"))).toString("utf8");
    assert.equal(restored, `payload-for-${names[0]}\n`.repeat(50));
  });

  it("gzips oversized finished transcripts immediately even when within the newest keepRaw count", async () => {
    const small = "acp-2026-12-04T00-00-00.000Z.jsonl";
    const big = "acp-2026-12-04T01-00-00.000Z.jsonl";
    const bigPayload = "x".repeat(4096);
    await writeFile(join(dir, small), "small\n");
    await writeFile(join(dir, big), bigPayload);

    const compressed = await compressOldTranscripts(dir, 10, 1024);

    assert.equal(compressed, 1);
    assert.deepEqual((await readdir(dir)).sort(), [small, `${big}.gz`]);
    assert.equal(gunzipSync(await readFile(join(dir, `${big}.gz`))).toString("utf8"), bigPayload);
  });

  it("does nothing when raw transcript count is at or below keepRaw and below maxRawBytes, or when the directory does not exist", async () => {
    await writeFile(join(dir, "acp-2026-12-01T00-00-00.000Z.jsonl"), "hello\n");
    assert.equal(await compressOldTranscripts(dir, 2), 0);
    assert.deepEqual(await readdir(dir), ["acp-2026-12-01T00-00-00.000Z.jsonl"]);
    assert.equal(await compressOldTranscripts(join(dir, "missing"), 2), 0);
  });
});
