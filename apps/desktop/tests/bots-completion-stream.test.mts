import assert from "node:assert/strict";
import test from "node:test";
import * as api from "../src/renderer/src/features/bots/api.ts";

const requestId = "9d997daf-92db-4a39-9778-e442aec706fa";
const snapshot = (text: string, status = "streaming", version = 1) => ({
  request_id: requestId,
  messages: [
    {
      id: `bc_${requestId}_user`,
      request_id: requestId,
      text: "Hi",
      kind: "text",
      is_mine: true,
      created_at: 1000,
      deleted: false,
      status: "complete",
      version: 0,
    },
    {
      id: `bc_${requestId}_assistant`,
      request_id: requestId,
      text,
      kind: "markdown",
      is_mine: false,
      created_at: 1001,
      deleted: false,
      status,
      version,
    },
  ],
});
const frame = (name: string, payload: unknown) =>
  `event: ${name}\r\ndata: ${JSON.stringify(payload)}\r\n\r\n`;
const response = (chunks: Uint8Array[]) =>
  new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );

test("bot SSE consumes split UTF-8 frames and exposes incremental snapshots before done", async () => {
  assert.equal(typeof api.consumeBotCompletionEvents, "function");
  const bytes = new TextEncoder().encode(
    ": heartbeat\r\n\r\n" +
      frame("snapshot", snapshot("你好 🤖")) +
      frame("done", snapshot("你好 🤖 ready", "complete", 2)),
  );
  const seen: unknown[] = [];
  await api.consumeBotCompletionEvents(
    response(Array.from(bytes, (byte) => new Uint8Array([byte]))),
    requestId,
    new AbortController().signal,
    (event) => {
      seen.push(event);
    },
  );
  assert.deepEqual(seen, [
    snapshot("你好 🤖"),
    snapshot("你好 🤖 ready", "complete", 2),
  ]);
});

test("bot SSE rejects an unfinished response and never silently marks it done", async () => {
  const bytes = new TextEncoder().encode(
    frame("snapshot", snapshot("Partial")),
  );
  await assert.rejects(
    api.consumeBotCompletionEvents(
      response([bytes]),
      requestId,
      new AbortController().signal,
      () => {},
    ),
    /disconnected|incomplete/i,
  );
});

test("bot SSE rejects mismatched requests, invalid message roles and nonterminal done events", async () => {
  for (const payload of [
    { ...snapshot("Answer", "complete"), request_id: "another-request" },
    { ...snapshot("Answer", "complete"), messages: [] },
    {
      ...snapshot("Answer", "complete"),
      messages: [
        snapshot("Answer").messages[1],
        snapshot("Answer").messages[0],
      ],
    },
    snapshot("Answer", "streaming"),
  ]) {
    const bytes = new TextEncoder().encode(frame("done", payload));
    await assert.rejects(
      api.consumeBotCompletionEvents(
        response([bytes]),
        requestId,
        new AbortController().signal,
        () => {},
      ),
      /invalid|unsupported/i,
    );
  }
});

test("bot SSE cancellation closes the response reader", async () => {
  let cancelled = false;
  const abort = new AbortController();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(frame("snapshot", snapshot("Partial"))),
      );
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    api.consumeBotCompletionEvents(
      new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
      requestId,
      abort.signal,
      () => {
        abort.abort();
      },
    ),
    { name: "AbortError" },
  );
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});
