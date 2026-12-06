# Cairnly SDK (desktop copy)

The Python `cairnly_sdk` package as the Cairnly desktop runtime (`apps/runtime`) uses
it. This copy belongs to the desktop alone: it has no dependency on the hosted
services repository, and the desktop is free to change it (for example, to move
the chat wire types to a standard protocol such as AG-UI).

The hosted services keep their own SDK. Modules only they used were removed
from this copy: the agent decorator and worker HTTP server (`cairnly_sdk.agent`),
the OpenAI-style worker protocol (`cairnly_sdk.protocol`), the LLM gateway model
and client (`cairnly_sdk.llm_gateway`, `cairnly_sdk.llm`), RAG, the Mongo chat store,
worker history serialization, the object-storage, upload-router and
passthrough-model helpers, and the mesh verification middleware and selective
proxy.

## Packages

| Package | Purpose |
|---|---|
| `cairnly_sdk.app` | `CairnlyService` (the runtime's FastAPI shell), CORS, health, exception envelope, observability |
| `cairnly_sdk.auth` | Supabase Auth client (PKCE, magic link, refresh, user lookup), `to_cairnly_user`, sign-in pages |
| `cairnly_sdk.bots` | Bot definitions (A2A, chat completions) |
| `cairnly_sdk.chat` | Chat models, content parts, scratchpad tokens, `ChatService` |
| `cairnly_sdk.client` | Socket.IO / WebSocket chat protocol, stream sessions, event translation |
| `cairnly_sdk.core` | Config, composer preferences, error types |
| `cairnly_sdk.discovery`, `cairnly_sdk.registry` | Registry-backed service locator and URL resolver |
| `cairnly_sdk.marketplace` | Marketplace catalog client |
| `cairnly_sdk.mcp` | MCP client helpers, elicitation, roots, tool context |
| `cairnly_sdk.mesh` | Signing the actor context the runtime sends to hosted services (BFF, MR Hub) |
| `cairnly_sdk.skills` | Skill archive and policy |
| `cairnly_sdk.compression`, `cairnly_sdk.request_delta`, `cairnly_sdk.http_reuse` | Request encoding shared with the LLM proxy wire format |

## Development

```bash
cd packages/cairnly-sdk
uv sync --extra dev
uv run pytest
```

`apps/runtime` installs this package editable through
`[tool.uv.sources] cairnly-sdk = { path = "../../packages/cairnly-sdk", editable = true }`.
