import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { messageOf } from "./error-message.ts";

describe("messageOf", () => {
  it("gives an Error's message, and anything else thrown as a string", () => {
    assert.equal(messageOf(new Error("spawn cam ENOENT")), "spawn cam ENOENT");
    assert.equal(messageOf("plain text"), "plain text");
    assert.equal(messageOf(42), "42");
  });
});
