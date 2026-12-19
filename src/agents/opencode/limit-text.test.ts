import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyOpencodeError } from "./limit-text.ts";

// Verbatim from opencode's own message store: the 429 its free models answered with, and failures that are not a limit.
const FREE_LIMIT = "Error from provider (Console): Rate limit exceeded. Please try again later.";

describe("classifyOpencodeError", () => {
  it("polls on the free usage limit: the message prints no reset time", () => {
    assert.deepEqual(classifyOpencodeError({ message: FREE_LIMIT }), { kind: "poll" });
  });

  it("reads the OpenCode Go monthly cap as monthly, so the fallback chain can rotate past it", () => {
    // Verbatim from a real journal's turn_ended (2026-12-19), which halted the loop while unclassified.
    const message = "Internal error: OpenCode Go monthly usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console to keep going.";
    assert.deepEqual(classifyOpencodeError({ message }), { kind: "monthly" });
  });

  it("leaves other provider failures to the loop's own error path", () => {
    for (const message of ["Insufficient Balance", "Upstream request failed: Endpoint is unavailable.", "Authentication required: provider authentication required"]) {
      assert.equal(classifyOpencodeError({ message }), null, message);
    }
  });
});
