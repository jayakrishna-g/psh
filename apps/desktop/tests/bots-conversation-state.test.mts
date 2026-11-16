import assert from "node:assert/strict";
import test from "node:test";
import * as state from "../src/renderer/src/features/bots/conversation-state.ts";
import type {
  BotConversationPage,
  BotMessage,
} from "../src/renderer/src/features/bots/api.ts";

const message = (
  id: string,
  text: string,
  version: number,
  created_at = 100,
): BotMessage => ({
  id,
  text,
  version,
  created_at,
  request_id: "request",
  kind: "markdown",
  is_mine: false,
  status: "streaming",
  deleted: false,
});
const page = (items: BotMessage[], has_more = false): BotConversationPage => ({
  items,
  has_more,
  page_token: has_more ? "10" : null,
  chat_url: null,
});

test("late history reads preserve newer streamed text and terminal status", () => {
  const cached = page([
    { ...message("reply", "Finished answer", 4), status: "complete" },
    message("newer", "New reply", 1, 110),
  ]);
  const merged = state.mergeCompletionHistory(
    page([message("reply", "Old partial", 1)]),
    cached,
    true,
  );
  assert.deepEqual(
    merged.items.map((item) => [item.id, item.text, item.status]),
    [
      ["reply", "Finished answer", "complete"],
      ["newer", "New reply", "streaming"],
    ],
  );
});

test("pagination keeps newer versions without copying the latest page into older history", () => {
  const cached = page([
    message("reply", "New partial", 3),
    message("recent", "Recent answer", 1, 200),
  ]);
  const merged = state.mergeCompletionHistory(
    page([message("reply", "Old partial", 1)], true),
    cached,
    false,
  );
  assert.deepEqual(
    merged.items.map((item) => [item.id, item.text]),
    [["reply", "New partial"]],
  );
  assert.equal(merged.page_token, "10");
});

test("completion failures explain credential, provider and persistence errors without exposing diagnostics", () => {
  for (const [status, error_code, label] of [
    ["error", "bots_endpoint_auth", "endpoint_auth_error"],
    ["error", "bots_endpoint_rate_limited", "endpoint_rate_limited"],
    ["error", "bots_endpoint_timeout", "reply_timeout"],
    ["error", "bots_storage_unavailable", "storage_error"],
    ["error", "unknown_private_details", "reply_failed"],
    ["cancelled", "bots_reply_cancelled", "reply_stopped"],
    ["interrupted", "bots_reply_interrupted", "reply_interrupted"],
  ] as const) {
    assert.equal(state.completionReplyLabel({ status, error_code }), label);
  }
});
