import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { keyLineValues } from "./git-probe.ts";

describe("keyLineValues", () => {
  it("reads the key in the last paragraph, as git's own trailers do", () => {
    assert.deepEqual(keyLineValues("ship R-1\n\nDEF-201 fixed.\n\nOrder-Done: 1\n", "Order-Done"), ["1"]);
  });

  it("reads the key in a paragraph a harness's sign-off follows", () => {
    const message = "ship R-1\n\nOrder-Done: 2\n\nGenerated with [Devin](https://devin.ai)\n\nCo-Authored-By: Devin <bot@example.com>\n";
    assert.deepEqual(keyLineValues(message, "Order-Done"), ["2"]);
  });

  it("reads every line of the key, in order, whatever the key's case", () => {
    assert.deepEqual(keyLineValues("ship\n\norder-done: 3\nOrder-Done:4, 5 \n", "Order-Done"), ["3", "4, 5"]);
  });

  it("leaves out a mention inside a sentence, an indented one and an empty value", () => {
    const message = "ship\n\nThe trailer Order-Done: 6 closes it.\n  Order-Done: 7\nOrder-Done:\n";
    assert.deepEqual(keyLineValues(message, "Order-Done"), []);
  });
});
