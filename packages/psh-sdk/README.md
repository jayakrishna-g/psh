# psh SDK (desktop copy)

The Python `psh_sdk` package as the psh desktop runtime (`apps/runtime`) uses
it. This copy belongs to the desktop alone: it has no dependency on the hosted
services repository, and the desktop is free to change it (for example, to move
the chat wire types to a standard protocol such as AG-UI).

The hosted services keep their own SDK. Modules only they used were removed
from this copy: the agent decorator and worker HTTP server (`psh_sdk.agent`),
the OpenAI-style worker protocol (`psh_sdk.protocol`), the LLM gateway model
and client (`psh_sdk.llm_gateway`, `psh_sdk.llm`), RAG, the Mongo chat store,
worker history serialization, the object-storage, upload-router and
passthrough-model helpers, and the mesh verification middleware and selective
proxy.

## Packages

| Package | Purpose |
|---|---|
| `psh_sdk.app` | `PshService` (the runtime's FastAPI shell), CORS, health, exception envelope, observability |
| `psh_sdk.auth` | Supabase Auth client (PKCE, magic link, refresh, user lookup), `to_psh_user`, sign-in pages |
| `psh_sdk.bots` | Bot definitions (A2A, chat completions) |
| `psh_sdk.chat` | Chat models, content parts, scratchpad tokens, `ChatService` |
| `psh_sdk.client` | Socket.IO / WebSocket chat protocol, stream sessions, event translation |
| `psh_sdk.core` | Config, composer preferences, error types |
| `psh_sdk.discovery`, `psh_sdk.registry` | Registry-backed service locator and URL resolver |
| `psh_sdk.marketplace` | Marketplace catalog client |
| `psh_sdk.mcp` | MCP client helpers, elicitation, roots, tool context |
| `psh_sdk.mesh` | Signing the actor context the runtime sends to hosted services (BFF, MR Hub) |
| `psh_sdk.skills` | Skill archive and policy |
| `psh_sdk.compression`, `psh_sdk.request_delta`, `psh_sdk.http_reuse` | Request encoding shared with the LLM proxy wire format |

## Development

```bash
cd packages/psh-sdk
uv sync --extra dev
uv run pytest
```

`apps/runtime` installs this package editable through
`[tool.uv.sources] psh-sdk = { path = "../../packages/psh-sdk", editable = true }`.
