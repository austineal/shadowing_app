import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { ask } from "./claude.js";

/** Runs ask() against a stand-in for the API that streams `text` and stops for `stopReason`. */
async function askStub(text: string, stopReason: string): Promise<unknown> {
  const events = [
    {
      type: "message_start",
      message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ];
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const before = process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await ask({ apiKey: "test", model: "x", effort: "medium", schema: {}, system: "", user: "hi" });
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = before;
    server.closeAllConnections();
    server.close();
  }
}

test("ask returns the JSON of a finished reply", async () => {
  assert.deepEqual(await askStub('{"a":1}', "end_turn"), { a: 1 });
});

test("ask rejects a reply that never matched the schema, even if it parses", async () => {
  await assert.rejects(askStub('{"a":1}', "schema_enforcement_failed"), /incomplete \(schema_enforcement_failed\)/);
});
