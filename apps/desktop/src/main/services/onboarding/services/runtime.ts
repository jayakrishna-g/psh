import type { OnboardingCapabilityService, OnboardingItemStatusResult, OnboardingServiceContext } from '../types.js';

function runtimeStatus(context: OnboardingServiceContext): OnboardingItemStatusResult {
  const debug = context.orchestrator.getDebugInfo();
  const runtimeStatusValue = debug.runtime.runtimeStatus;
  const ready = runtimeStatusValue === 'ready' && Boolean(debug.runtime.runtimeUrl);
  const failed = runtimeStatusValue === 'error';
  const canRebuildDatabase =
    failed && debug.runtime.runtimeErrorCode === 'migration_failed_terminal';

  return {
    status: ready ? 'complete' : failed ? 'failed' : 'pending',
    detail: ready
      ? "You're all set — the runtime is running."
      : failed
        ? debug.runtime.runtimeError ?? "Something went wrong while setting up the runtime."
        : "We're getting the runtime ready for you.",
    error: failed ? debug.runtime.runtimeError : null,
    metadata: {
      runtimeStatus: runtimeStatusValue,
      runtimeUrl: debug.runtime.runtimeUrl,
      authenticated: Boolean(debug.user),
      phase: debug.runtime.phase,
      runtimeErrorCode: debug.runtime.runtimeErrorCode,
    },
    // Runtime setup is automatic. Only a terminal migration failure exposes
    // the preservation-first, explicitly confirmed last-resort rebuild.
    actions: canRebuildDatabase
      ? [{
          id: 'rebuild-database',
          label: 'Start fresh from chat files',
          kind: 'start',
          variant: 'outline',
        }]
      : [],
  };
}

export function createRuntimeService(context: OnboardingServiceContext): OnboardingCapabilityService {
  return {
    itemId: 'runtime-ready',
    async getStatus() {
      return runtimeStatus(context);
    },
    async runAction(request) {
      if (request.actionId === 'check') {
        return { ok: true, message: 'Runtime status refreshed.' };
      }
      if (request.actionId === 'setup') {
        try {
          await context.orchestrator.retryRuntimeStartupFromUser();
          // Use the post-condition helper instead of inspecting individual
          // fields — it catches version-mismatch, error, and missing-URL
          // cases uniformly.
          if (!context.orchestrator.isRuntimeTrulyReady()) {
            const debug = context.orchestrator.getDebugInfo();
            return {
              ok: false,
              message: debug.runtime.runtimeError ?? 'Runtime setup did not complete.',
            };
          }
          return { ok: true, message: 'Runtime is ready.' };
        } catch (error) {
          return {
            ok: false,
            message: error instanceof Error ? error.message : 'Something went wrong while setting up the runtime.',
          };
        }
      }
      if (request.actionId === 'rebuild-database') {
        if (request.payload?.confirmed !== true) {
          return {
            ok: false,
            message: 'Explicit confirmation is required before rebuilding the runtime database.',
          };
        }
        try {
          const result = await context.orchestrator.rebuildRuntimeDatabaseFromUser(true);
          if (!context.orchestrator.isRuntimeTrulyReady()) {
            return { ok: false, message: 'Database rebuilt, but the runtime did not become ready.' };
          }
          return {
            ok: true,
            message: result.chat_recovery_deferred
              ? 'Database rebuilt. Use Settings > Chat history recovery to restore chats.'
              : `Database rebuilt. Recovered ${result.recovered_chat_count} chat${result.recovered_chat_count === 1 ? '' : 's'}.`,
          };
        } catch (error) {
          return {
            ok: false,
            message: error instanceof Error ? error.message : 'Database rebuild failed.',
          };
        }
      }
      return { ok: false, message: `Unsupported runtime action "${request.actionId}".` };
    },
  };
}
