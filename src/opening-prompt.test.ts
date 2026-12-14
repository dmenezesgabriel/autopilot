import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { openingPrompt } from "./session.ts";

let dir = "";
let file = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "opening-prompt-"));
  file = join(dir, "prompt-execution.md");
  await writeFile(file, "# Execution session\n");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("openingPrompt", () => {
  it("attaches the prompt file, says to follow it, then states the standing rules as one block", async () => {
    const blocks = await openingPrompt(file, ["Rule one.", "Rule two."], []);

    assert.deepEqual(blocks, [
      {
        type: "resource",
        resource: {
          uri: `file://${file}`,
          mimeType: "text/markdown",
          text: "# Execution session\n",
        },
      },
      { type: "text", text: "Follow prompt-execution.md (attached)." },
      { type: "text", text: "Rule one.\nRule two." },
    ]);
  });

  it("adds no rules block when the repository configures none", async () => {
    const blocks = await openingPrompt(file, [], []);

    assert.equal(blocks.length, 2);
  });

  it("gives the open orders as a block of their own after the rules", async () => {
    const blocks = await openingPrompt(file, ["Rule one."], [{ id: 4, text: "Fix DEF-201 first.", openedAt: "2026-12-03T20:00:00.000Z" }]);

    assert.equal(blocks.length, 4);
    assert.match(blocks[3]?.type === "text" ? blocks[3].text : "", /^Open orders from the orchestrator\.[\s\S]*\n- 4: Fix DEF-201 first\.$/);
  });

  it("includes the session-owned AUTOPILOT_SCRATCH directory block when scratchDir is provided", async () => {
    const scratch = join(dir, ".autopilot-run", "scratch");
    const blocks = await openingPrompt(file, ["Rule one."], [], scratch);

    assert.equal(blocks.length, 4);
    assert.match(
      blocks[2]?.type === "text" ? blocks[2].text : "",
      new RegExp(`Ephemeral scratch directory for this session: .*\\(\\$AUTOPILOT_SCRATCH, on disk`),
    );
  });
});
