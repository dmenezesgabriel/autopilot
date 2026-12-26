import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { countCommitsIn } from "./commit-graph.ts";

/** `side` left the main line at `b` and came back in the merge `m`. */
const LISTING = ["d m", "m c side", "side b", "c b", "b a", "a", ""].join("\n");

const count = (from: string, to: string): number | null | undefined => countCommitsIn(LISTING, [{ from, to }])[0];

describe("countCommitsIn", () => {
  it("counts what `to` has and `from` does not, the merge itself left out", () => {
    assert.equal(count("b", "d"), 3);
    assert.equal(count("a", "b"), 1);
  });

  it("leaves out a side branch `from` already holds", () => {
    assert.equal(count("side", "d"), 2);
    assert.equal(count("side", "c"), 1);
  });

  it("is 0 for one commit against itself, and for a `to` that `from` already holds", () => {
    assert.equal(count("c", "c"), 0);
    assert.equal(count("d", "a"), 0);
  });

  it("is null for a commit the listing lacks, and still counts the other ranges", () => {
    assert.deepEqual(countCommitsIn(LISTING, [{ from: "gone", to: "d" }, { from: "a", to: "b" }]), [null, 1]);
  });

  it("reads an abbreviated hash as the one commit it begins, and never guesses between two", () => {
    const listing = "abc1 abd2\nabd2\n";

    assert.deepEqual(countCommitsIn(listing, [{ from: "abd", to: "abc" }, { from: "ab", to: "abc1" }]), [1, null]);
  });

  it("refuses a listing that leaves out a parent", () => {
    assert.throws(() => countCommitsIn("b a\n", [{ from: "a", to: "b" }]), /expected parent "a" to be listed/);
  });
});
