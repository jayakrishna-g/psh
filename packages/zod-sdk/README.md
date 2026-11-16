# Zod SDK (desktop copy)

The Python `zod_sdk` package as the Zod desktop runtime (`apps/runtime`) uses
it. This copy belongs to the desktop alone: it has no dependency on the hosted
services repository, and the desktop is free to change it (for example, to move
the chat wire types to a standard protocol such as AG-UI).

The hosted services keep their own SDK. Modules only they used were removed
from this copy: the agent decorator and worker HTTP server (`zod_sdk.agent`),
the OpenAI-style worker protocol (`zod_sdk.protocol`), the LLM gateway model
and client (`zod_sdk.llm_gateway`, `zod_sdk.llm`), RAG, the Mongo chat store,
worker history serialization, the object-storage, upload-router and
passthrough-model helpers, and the mesh verification middleware and selective
proxy.

## Packages

| Package | Purpose |
|---|---|
| `zod_sdk.app` | `ZodService` (the runtime's FastAPI shell), CORS, health, exception envelope, observability |
| `zod_sdk.auth` | Supabase Auth client (PKCE, magic link, refresh, user lookup), `to_zod_user`, sign-in pages |
| `zod_sdk.bots` | Bot definitions (A2A, chat completions) |
| `zod_sdk.chat` | Chat models, content parts, scratchpad tokens, `ChatService` |
| `zod_sdk.client` | Socket.IO / WebSocket chat protocol, stream sessions, event translation |
| `zod_sdk.core` | Config, composer preferences, error types |
| `zod_sdk.discovery`, `zod_sdk.registry` | Registry-backed service locator and URL resolver |
| `zod_sdk.marketplace` | Marketplace catalog client |
| `zod_sdk.mcp` | MCP client helpers, elicitation, roots, tool context |
| `zod_sdk.mesh` | Signing the actor context the runtime sends to hosted services (BFF, MR Hub) |
| `zod_sdk.skills` | Skill archive and policy |
| `zod_sdk.compression`, `zod_sdk.request_delta`, `zod_sdk.http_reuse` | Request encoding shared with the LLM proxy wire format |

## Development

```bash
cd packages/zod-sdk
uv sync --extra dev
uv run pytest
```

`apps/runtime` installs this package editable through
`[tool.uv.sources] zod-sdk = { path = "../../packages/zod-sdk", editable = true }`.
