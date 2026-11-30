import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyOpencodeError } from "./limit-text.ts";

// Verbatim from opencode's own message store: the 429 its free models answered with, and failures that are not a limit.
const FREE_LIMIT = "Error from provider (Console): Rate limit exceeded. Please try again later.";

describe("classifyOpencodeError", () => {
  it("polls on the free usage limit: the message prints no reset time", () => {
    assert.deepEqual(classifyOpencodeError({ message: FREE_LIMIT }), { kind: "poll" });
  });

  it("leaves other provider failures to the loop's own error path", () => {
    for (const message of ["Insufficient Balance", "Upstream request failed: Endpoint is unavailable.", "Authentication required: provider authentication required"]) {
      assert.equal(classifyOpencodeError({ message }), null, message);
    }
  });
});
