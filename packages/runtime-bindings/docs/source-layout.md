# Source Layout

`src/` is intentionally folder-only. Published package subpaths are wired through `package.json` exports, so implementation files can live under domain folders without root-level source shims.

## Folders

- `auth/`: shared login/logout flow helpers.
- `catalog/`: catalog normalization and install metadata.
- `chat/`: transcript, structured message, timeline, tool-label, todo, approval, and chat operation helpers.
- `composer/`: mode/model/tool selection, slash suggestions, context indicator, and runtime utility commands.
- `core/`: shared runtime contracts, types, client identity, and auth header helpers.
- `entrypoints/`: curated public entrypoints for `cairnly-runtime-bindings`, `cairnly-runtime-bindings/node`, `cairnly-runtime-bindings/react`, and `cairnly-runtime-bindings/streaming`.
- `node-runtime/`: Node-only runtime bootstrap, binary discovery, CLI process adapter, variant loading, version helpers, and the optional `toolchain/` prereq installer. Browser and webview code must not import this folder directly.
- `react-bindings/`: TanStack Query hooks and React state adapters.
- `runtime-api/`: runtime HTTP transport, lifecycle helpers, runtime metadata manager, compatibility checks, and mutations/queries.
- `streaming-core/`: Socket.IO chat transport, resumable sessions, and multi-chat stream state management. Downstream clients should prefer the `./streaming` entrypoint.
- `state/`: client view state, protocol shape, and cache key helpers.
- `workspace/`: workspace discovery, registration context, and session identity helpers.
- `controllers/`: stateful controller wrappers used by clients that want higher-level runtime orchestration.
- `facades/`: client-specific runtime facades that adapt common bindings into desktop, CLI, or ACP-facing shapes.
- `runtime-supervision/`: daemon probing, restart backoff, and runtime supervisor helpers.
- `wire/`: lightweight in-process event bus and wire contracts.

Keep new implementation code in one of the folders above when it has a clear owner. Add a new folder only when a module has different runtime constraints or a distinct ownership boundary.
