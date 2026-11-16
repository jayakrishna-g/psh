export {
  fetchRuntimeHealth,
  fetchRuntimeReady,
  fetchRuntimeReadyError,
} from '../../runtime-api/runtime.js';
import { waitForHealth, waitForReady } from '../../runtime-api/runtime.js';

export { waitForHealth, waitForReady };

// Probe budgets for explicitly attached runtimes. Managed startup is bounded
// by the Runtime CLI. Windows gets a larger budget because the daemon's first
// launch after a fresh PyApp install is slow because security scanners and
// Python bytecode compilation can make the first `/ready` probe take much
// longer than macOS/Linux.
export const RUNTIME_HEALTH_TIMEOUT_MS = process.platform === 'win32' ? 30_000 : 10_000;
export const RUNTIME_READY_TIMEOUT_MS = process.platform === 'win32' ? 120_000 : 30_000;
