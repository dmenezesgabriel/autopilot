import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { nextRowOf, type LoopContext } from "./loop-context.ts";
import type { Workflow } from "./workflow.ts";

/** Only what nextRowOf reads: the repository and the workflow's backlog source. */
const contextFor = (repoRoot: string, backlog: Workflow["backlog"]): LoopContext =>
  ({ repoRoot, workflow: { backlog } }) as unknown as LoopContext;

describe("nextRowOf", () => {
  it("reads the row the backlog marks as next, and null once no row carries the marker", async () => {
    const repo = await mkdtemp(join(tmpdir(), "next-row-"));
    try {
      await mkdir(join(repo, "docs"));
      const file = join(repo, "docs/backlog.md");
      const backlog = { source: "markdown", file: "docs/backlog.md", marker: "← next" } as const;
      await writeFile(file, "| `ID-1` | shipped |\n| `ID-2` | open ← next |\n");
      assert.equal(await nextRowOf(contextFor(repo, backlog)), "ID-2");

      await writeFile(file, "| `ID-1` | shipped |\n| `ID-2` | shipped |\n");
      assert.equal(await nextRowOf(contextFor(repo, backlog)), null);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
