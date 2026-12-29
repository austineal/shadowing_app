import { test } from "node:test";
import assert from "node:assert/strict";
import { UserError, userMessage } from "./errors.js";

test("userMessage passes on messages written for the learner and hides the rest", () => {
  assert.equal(userMessage(new UserError("The deck has no cards.")), "The deck has no cards.");
  assert.equal(userMessage(new Error('ElevenLabs failed (401): {"detail":1}'), "Try later."), "Try later.");
  assert.equal(userMessage("boom"), "Something went wrong. Try again in a few minutes.");
});
