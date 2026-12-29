import assert from "node:assert/strict";
import { test } from "node:test";

process.env.FIREBASE_CONFIG ??= JSON.stringify({ projectId: "demo-test", storageBucket: "demo-test" });
const { correctSegments } = await import("./study.js");

test("corrections replace every matching phrase and keep what was first heard", () => {
  const segments = [
    { id: "a", text: "Un vers d'eau." },
    { id: "b", text: "Merci." },
    { id: "c", text: "Un  vers d'eau.", heard: "Hein vers d'eau." },
  ];
  assert.deepEqual(correctSegments(segments, new Map([["Un vers d'eau.", "Un verre d'eau."]])), [
    { id: "a", text: "Un verre d'eau.", heard: "Un vers d'eau." },
    { id: "b", text: "Merci." },
    { id: "c", text: "Un verre d'eau.", heard: "Hein vers d'eau." },
  ]);
});
