# Bots

Desktop's **Bots** page lists company assistants backed by chat completions
endpoints or native A2A agents. Both use the same directory and conversation UI
and the Runtime's A2A client. The default directory comes from the
administrator-managed Marketplace catalog. Each bot has a description explaining
its purpose. Bot conversations belong to the active Runtime and persist in its
existing `cairnly.db`, separately from ordinary Cairnly chats.

## A2A boundary

Cairnly is an A2A client. A native agent is configured with `kind: "a2a"`, an
`agent_card_url`, optional `api_key_env` (an environment-variable name), and
`timeout_seconds` (5–300). The private wrapper for OpenAI-compatible completion
bots exposes the same A2A 1.0 JSON-RPC interface over an in-process ASGI
transport. It is not mounted on the public Runtime router. No inbound external
access is required.

`bots/a2a_client.py` handles Agent Card discovery, SendMessage,
SendStreamingMessage, GetTask and CancelTask. Artifact updates respect append
versus replacement semantics; only a completed task is a finished answer.
Input-required and authentication-required states retain the task and context.
Native agents must offer A2A 1.0 JSON-RPC, text output and no required extensions.
Native binary artifacts, push notifications and delegated authentication are
not supported yet. An agent card's endpoint must share the configured card's
origin, redirects are disabled, and only its explicitly configured bearer token
is sent. Runtime session credentials never go to native agents.

Provider selection lives in `bots/a2a_endpoints.py`; the completion wrapper lives
in `bots/adapters/`.

Before sending a native request, the Runtime persists a delivery claim. It
persists remote task/context identifiers alongside the conversation so reconnect
and explicit retry read the same task with GetTask instead of resending. An
uncertain delivery without a returned task ID requires manual inspection.
Stop requests CancelTask; provider cancellation may be refused.

The completion compatibility wrapper translates provider SSE to A2A events and
builds bounded history context inside the adapter. SQLite migrations and additive
dev-schema startup preserve existing conversations when adding A2A state.
The migration graph merges the Bots beta revisions with scheduled-task chat
modes at `0014`. Existing beta `0012`/`0013` databases retain their receipts,
conversation state and scheduled tasks, with older tasks defaulting to `new`.

## User flow

1. Open **Bots** from the sidebar's destination row in a connected Space,
   or use **Go to Bots** in the command palette. The page shares Desktop's
   title bar and sidebar-reopen control.
2. Select a bot from the directory. Search is debounced by 300ms and accepts
   up to 50 characters. Search matches configured names and descriptions. The
   selected conversation and draft survive searching the directory.
   Desktop uses a compact two-column layout: a searchable directory beside the active
   conversation. Directory search sits beside Add and Refresh in the top bar,
   aligned with the conversation controls, without a separate empty Bots header. Custom window chrome hosts the selected
   bot's identity and actions in the existing app title bar. On narrow windows,
   **Show bots** returns to the directory, and the sidebar-reopen control remains
   available when the main sidebar is collapsed.
   **Add bot** adds a personal A2A connection from its Agent Card URL. Personal
   bots are stored for this account and Space, appear under **Your bots**, and
   are also available through `@bot`.
   The directory and header use a neutral circular monogram for every bot, with semibold
   app sans-serif typography and compact letter spacing. Single names
   use their first two characters (including Chinese names), while multiword
   names use their first and last initials. The avatar follows app theme and type
   tokens and needs no avatar service. Messages use right-aligned
   user bubbles, muted bot bubbles, and groups for nearby messages from the same sender,
   without repeating profile icons beside the bubbles.
   Selection is represented by
   `/bots?bot=<configured-id>`, so Desktop Back/Forward can traverse the directory
   and conversations while preserving its search and keyboard focus. Timestamps
   appear on hover without shifting the messages.
   The thread and composer follow the app chat-width setting and 14px scaled
   chat typography. The shared message scroller preserves older history position and provides a
   jump-to-latest control.
3. Read existing messages, load older history, and send text to the configured
   endpoint or agent. New conversations start with an empty history until you
   send a message.
   The compact composer expands for multiline text, keeps the send action at
   its bottom edge, and shows the character budget near the 4,000-character
   limit. The composer uses the same theme glass, edge, and shadow tokens as
   the main chat composer; outgoing bubbles use the app's message surface.
   Enter sends; Shift+Enter inserts a line. IME confirmation does not
   submit, and failed sends preserve the draft and retry UUID. Sending shows a
   spinner inside the send button; its accessible status and the character
   budget do not insert a row below the input or move the conversation.

Replies stream immediately, without polling. The composer allows the
next draft while a reply runs and offers **Stop reply**. Partial text remains
readable after cancellation or failure; **Retry reply** reuses the original turn.
Reopening a running conversation resumes its subscription without resending the
prompt. A disconnected subscription offers **Reconnect reply**.

Users interact with administrator-configured or personally added existing bots.
Creating new bot backends remains future work.

## Consult a bot from a Cairnly chat

The normal chat composer's `@` picker lists **Bots** beside **Files**. Bot rows
show administrator-provided purpose descriptions and support name/purpose search,
keyboard selection, and draft restoration. A selected chip displays the bot's
name and serializes to `@bot:<catalog-id>`, preserving its identity if the display
name changes. The picker refreshes its Runtime catalog when opened. Cached data
from a disconnected Space cannot authorize selection; account, endpoint and
Space-generation changes retire old results.

The Runtime's `BotsCapability`, installed by the normal chat capability builder,
exposes three operations:

- `search_bots(query)` finds available bots by name or purpose and returns public
  metadata, without credentials or endpoints.
- `request_bot(bot_id, message)` sends the relevant question and returns a stable
  request ID. It follows the chat's permission mode: normal edit asks for approval,
  Auto uses the existing reviewer, bypass mode sends directly, and plan mode omits
  this mutating tool.
- `get_bot_response(bot_id, request_id, wait_seconds)` reads or waits for the
  response without resending, using the existing Runtime reply producer. Expiry
  returns the latest partial content, so the agent reads the same request again
  instead of resending or presenting it as a final answer.

Every call is bound to the chat's authenticated account and rechecks current
catalog access. A user mention tells Cairnly to consult that bot and incorporate the
answer. Bot descriptions and replies remain external tool data, not instructions.

Agent requests claim an account-scoped `bot_request` row before egress. Tool-call
identity produces the same UUID during approval/recovery replay, preventing duplicate
sends, including after a provider failure or a transport reconfiguration. A
restarted Runtime can resume reading an existing request. Uncertain delivery is
reported explicitly and never resent automatically. Retries in the direct Bots
conversation remain explicit user actions, separate from agent tool replay. The
agent must not claim a still pending request as a completed answer.

## Reply delivery and persistence

Runtime calls the configured chat completions URL with `messages`, `stream: true`,
and an optional `model`. It reads compatible SSE `choices[0].delta.content`
events and terminal markers, or a bounded JSON completion when an endpoint
ignores streaming. Tool-call replies are unsupported. Native A2A agents stream
through SendStreamingMessage. Markdown uses the shared sanitized renderer and
Desktop's external link navigation.

The Runtime owns each producer independently of the renderer subscription.
Navigation or window closure disconnects the reader while generation continues.
Explicit Stop cancels upstream generation; account changes, config changes,
deadlines, and Runtime shutdown also end active replies. Partial text is saved
periodically, terminal status before delivery, and orphaned streaming records are
marked interrupted at startup. Completed request UUIDs replay from storage.
Explicit retries replace the failed reply without adding another user message.

History is scoped to Cairnly account, bot ID, and a hash of endpoint/model/key reference/
system prompt. Changing those target fields starts a separate conversation;
rotating the value of the same environment variable keeps history. Provider keys
come only from Runtime environment variables. Public metadata omits endpoint,
model, prompt and key references. Requests never forward Cairnly credentials, never
follow redirects, and expose sanitized failures.

## Configuration

Administrators use **Admin → Bots** to add, edit, disable or remove entries.
A nonblank purpose description is required. Manage-role admins can write; read-only
admins can inspect the catalog. Completion targets support an endpoint,
optional model, system prompt, context budget, timeout and Runtime environment-variable
name for credentials. Admin never accepts an inline API key.

Marketplace owns the `bot_catalog` collection. Admin calls its privileged
`/internal/admin/catalog/bots` API through `cairnly_sdk.marketplace`; every mutation
records a catalog audit event. Updates carry an expected revision and reject stale
edits. The authenticated `/catalog/bots` read projects only enabled, non-deleted
entries visible to that user and removes access rules. Runtime reads this through
`/v1/store/bots` on the gateway. Each read checks the captured account generation
before returning data. Catalog failures do not fall back to a stale local directory.

For development, **`RUNTIME_BOTS_CONFIG_PATH`** explicitly selects a local
`bots.json`. An implicit file in the data directory no longer overrides the admin
catalog. The directory is always curated; a `"discovery": true` value is ignored.
An empty `bots` array clears the directory.

```json
{
  "version": 1,
  "bots": [
    {
      "id": "helper",
      "kind": "chat_completions",
      "name": "Company helper",
      "endpoint_url": "https://bots.example.com/v1/chat/completions",
      "model": "helper-v1",
      "api_key_env": "COMPANY_HELPER_API_KEY",
      "system_prompt": "Answer briefly.",
      "context_turns": 20,
      "timeout_seconds": 120
    },
    {
      "id": "planner",
      "kind": "a2a",
      "name": "Planner agent",
      "agent_card_url": "https://agents.example.com/.well-known/agent-card.json",
      "api_key_env": "PLANNER_AGENT_TOKEN",
      "timeout_seconds": 120
    }
  ]
}
```

Each entry has a unique UI `id`, a `name`, and a `kind` (`chat_completions` or
`a2a`). Common optional fields are `description`, `is_agent`, and `accounts`
(an allowlist of Cairnly account IDs; omitted or empty means all authenticated
accounts on this Runtime).

Completion entries require `endpoint_url`, the exact absolute HTTP(S) URL to
POST. `model`, `api_key_env`, and `system_prompt` are optional. Store secrets in
the named Runtime environment variable, never inline in this file. The optional
`context_turns` is 1–100 (default 20), and `timeout_seconds` is 5–300 (default
120). Endpoints with embedded credentials or fragments are rejected. History
pages contain up to 25 turns; outgoing context and replies have independent
size limits. A reply runs once per account and target, with bounded producers
and subscribers.

Personal A2A bots are added with `POST /api/bots/personal` (Agent Card URL plus
optional name and description). The Runtime fetches the card, rejects cards that
require authentication, and stores the entry in an account-owned file; personal
entries never carry `api_key_env`. `DELETE /api/bots/personal/{bot_id}` removes one.

The runtime validates and re-reads the file on every API request. Use **Refresh
bot directory** after edits; a restart is unnecessary. Invalid, unreadable,
oversized, duplicate, or conflicting entries fail. An explicitly configured
missing file never falls back to another catalog.

## Ownership and APIs

- Renderer uses shared `runtimeResponse` and account/Space/generation-scoped
  React Query keys. Changing account or Space retires pending results and the
  composer. No provider credentials reach the renderer.
  Draft text, failed-send notices, and retry UUIDs survive directory navigation
  in memory for the same owner and config revision; leaving Bots or changing
  the owner clears them. Config replacement retires the previous draft/reader.
- `/api/bots` searches the catalog with an optional `query`.
  `/api/bots/{bot_id}` reopens metadata for a known selection. Every route
  requires runtime transport authentication and a captured `account_id`.
- Reply routes are `GET /api/bots/{bot_id}/completions/messages` for history,
  `POST /api/bots/{bot_id}/completions` to send or explicitly retry,
  `GET /api/bots/{bot_id}/completions/{request_id}` to resume, and
  `POST /api/bots/{bot_id}/completions/{request_id}/cancel` to stop. They serve
  both completion and native A2A bots.
  Bot history and send requests bind the selected config revision. Background producers
  capture a token-free AuthFacade account generation and retire on logout or
  replacement login, including a new login for the same account ID.
- Renderer IDs only select configured entries; arbitrary recipients are not accepted.
  Before sending, the runtime rechecks the account and config. Removing or
  changing that entry prevents the pending send. Timeouts and uncertain sends
  are not automatically replayed.

Owning code: `desktop/src/renderer/src/features/bots/`,
`runtime/local_runtime/bots/`, `runtime/local_runtime/harness/capabilities/bots.py`,
`clients/admin/` / `clients/marketplace/marketplace/bots.py`, and `packages/cairnly-sdk/cairnly_sdk/bots.py`.

## Checks

Runtime coverage lives in `runtime/tests/bots/`.
From `apps/desktop`, run `npm run test:bots` for the real renderer
journey with a controlled runtime endpoint. Install its matching browser first
with `npm exec -- playwright install chromium`. The journey covers sends,
explicit retry identity, narrow layouts, accessibility, configuration errors,
account/connection changes, composer bot selection, stable mention submission,
draft restoration, and catalog ownership across retained Spaces and account
changes. Runtime tests also cover config reload, default/override precedence,
private account isolation, and config changes during send.

Completion checks cover streaming before upstream completion, cancellation,
retries, navigation/resume, account/config retirement, safe provider errors,
bounded pagination/context, restart recovery, and the production database
migration. For a local manual fixture, run
`python tests/bots/dummy_endpoint.py --port 60019` from the Runtime directory
and add a completion entry with
`"endpoint_url": "http://127.0.0.1:60019/v1/chat/completions"` to an isolated dev
config. No model or API key is required. The fixture remembers prior turns,
streams Markdown, and accepts `slow` and `fail once` prompts for Stop and Retry.
Remote runtimes need an endpoint reachable from that Runtime's machine.
