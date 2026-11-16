/**
 * Cross-client controllers — barrel export.
 *
 * These controllers wrap existing primitives (`createLocalRuntimeCliAdapter`,
 * `AuthManager`, etc.) and publish lifecycle events on a shared `EventBus`.
 * Designed to be usable from any client that needs in-process subsystem
 * coordination — desktop main, ACP adapter, CLI, future VS Code extension.
 *
 * Workspace switching, SSH tunnels, chat tab management, etc. are
 * **desktop-only** concerns and live in `desktop-client/src/main/controllers/`,
 * not here.
 */
export * from './runtime.js';
export * from './auth.js';
