/**
 * In-process event bus — barrel export.
 *
 * Currently exposes only `EventBus<E>` and `CoreBusEvent`. The bus is the
 * pub/sub the desktop Electron main process (and any future client that
 * needs in-process subsystem coordination) uses to coordinate
 * RuntimeController, AuthController, etc.
 *
 * Renderer concerns (chat streaming, MCP errors, per-chat state) are NOT
 * on this bus — the desktop renderer talks directly to the runtime via
 * TanStack Query + `socket.io-client`, so those events never enter main.
 *
 * NOT to be confused with `protocol.ts` (the UI ↔ host messaging types for
 * Electron IPC and VS Code postMessage).
 */
export * from './bus.js';
