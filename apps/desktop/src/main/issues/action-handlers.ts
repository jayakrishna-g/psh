/**
 * AppIssue action-handler registry.
 *
 * Single source of truth that maps every {@link AppIssueActionId} to its
 * main-process handler. The renderer never branches on action ids — it just
 * displays the action's `label` and dispatches via `IPC.appIssueRunAction`.
 *
 * Adding a new action:
 *   1. Add the id to {@link AppIssueActionId} in `shared/app-issues.ts`.
 *   2. Register a handler in {@link buildActionHandlers}.
 *   3. Whichever code path emits the issue includes the action in `actions[]`.
 *
 * Handlers must be idempotent — the renderer may dispatch the same action twice
 * if the user double-clicks. They must also be safe to call when the issue is
 * already dismissed (the orchestrator may dismiss out-of-band).
 */

import { app, clipboard } from 'electron';
import type Store from 'electron-store';
import log from 'electron-log/main.js';
import type {
  AppIssueActionId,
  AppIssueActionResult,
} from '../../shared/app-issues.js';
import type { DesktopStoreSchema } from '../config/store.js';
import { wipeRuntimeData, wipeRuntimeHome } from '../runtime/runtime-paths.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import type { OnboardingService } from '../services/onboarding/index.js';
import type { IssueStore } from './issue-store.js';

export type ActionHandlerContext = {
  /** Issue id the action was triggered from (so the registry can auto-dismiss). */
  issueId: string | null;
  /** Optional caller-provided payload (e.g. `{ url }` for copy actions). */
  payload: Record<string, unknown>;
};

export type ActionHandler = (
  ctx: ActionHandlerContext,
) => Promise<AppIssueActionResult> | AppIssueActionResult;

export type ActionHandlerDeps = {
  orchestrator: Orchestrator;
  onboardingService: OnboardingService;
  store: Store<DesktopStoreSchema>;
  issueStore: IssueStore;
  /**
   * Returns a sanitized diagnostics blob — used by `diagnostics.copy`. We
   * accept this as a thunk so it stays decoupled from the orchestrator surface
   * and easy to extend (Part 7 will wire in the per-service health map).
   */
  getDiagnostics: () => Promise<unknown>;
};

/**
 * Construct the full registry.  Returns a frozen map so accidental mutation
 * during runtime fails fast.
 */
export function buildActionHandlers(deps: ActionHandlerDeps): Readonly<Record<AppIssueActionId, ActionHandler>> {
  const { orchestrator, onboardingService, store, issueStore, getDiagnostics } = deps;

  const dismissAfter = (issueId: string | null): void => {
    if (issueId) issueStore.dismiss(issueId);
  };

  const handlers: Record<AppIssueActionId, ActionHandler> = {
    // ── Runtime ────────────────────────────────────────────────────────────
    'runtime.restart': async ({ issueId }) => {
      await orchestrator.restartRuntimeFromUser();
      dismissAfter(issueId);
      return { ok: true, dismissIssue: true };
    },
    'runtime.repair': async ({ issueId }) => {
      await orchestrator.repairRuntimeFromUser();
      dismissAfter(issueId);
      return { ok: true, dismissIssue: true };
    },
    'runtime.rebuildDatabase': async ({ issueId, payload }) => {
      if (payload.confirmed !== true) {
        return {
          ok: false,
          error: 'Explicit confirmation is required before rebuilding the runtime database.',
        };
      }
      const result = await orchestrator.rebuildRuntimeDatabaseFromUser(true);
      dismissAfter(issueId);
      const message = result.chat_recovery_deferred
        ? 'Database rebuilt and the old database was preserved. Use Settings > Chat history recovery to restore chats.'
        : `Database rebuilt and the old database was preserved. Recovered ${result.recovered_chat_count} chat${result.recovered_chat_count === 1 ? '' : 's'}.`;
      return { ok: true, dismissIssue: true, message };
    },

    // ── Diagnostics ────────────────────────────────────────────────────────
    'diagnostics.copy': async () => {
      const blob = await getDiagnostics();
      await clipboard.writeText(JSON.stringify(blob, null, 2));
      return { ok: true, message: 'Diagnostics copied to clipboard' };
    },

    // ── Issue management ───────────────────────────────────────────────────
    'issue.dismiss': ({ issueId }) => {
      dismissAfter(issueId);
      return { ok: true, dismissIssue: true };
    },

    // ── Auth ───────────────────────────────────────────────────────────────
    'auth.retry': async ({ issueId }) => {
      // Re-trigger the login flow. The orchestrator's existing handleMessage
      // path will short-circuit if a flow is already in-flight.
      await orchestrator.handleMessage({ type: 'login' });
      dismissAfter(issueId);
      return { ok: true, dismissIssue: true };
    },
    'auth.forceLogout': async ({ issueId }) => {
      // Nuclear logout — used when atomic logout's rollback hit a partial-failure
      // state and we just want everything cleared regardless.
      await orchestrator.forceLogoutFromUser();
      dismissAfter(issueId);
      return { ok: true, dismissIssue: true };
    },
    'auth.copyUrl': async ({ payload }) => {
      const url = typeof payload.url === 'string' ? payload.url : null;
      if (!url) return { ok: false, error: 'No sign-in URL available to copy' };
      await clipboard.writeText(url);
      return { ok: true, message: 'Sign-in URL copied to clipboard' };
    },

    // ── Last-resort safety net ─────────────────────────────────────────────
    'app.reset': async () => {
      // Nuke electron-store, the managed runtime home, and runtime-owned data,
      // then relaunch.
      // This is the always-works escape hatch: any future stuck state has a
      // way out via this single action.
      log.warn('[action-handlers] app.reset invoked — wiping state and relaunching');
      try {
        await orchestrator.prepareForQuit();
      } catch (err) {
        log.warn('[action-handlers] prepareForQuit failed during reset; continuing', err);
      }
      try {
        // electron-store: clear() preserves the file path but blanks the contents.
        store.clear();
      } catch (err) {
        log.warn('[action-handlers] electron-store clear failed; continuing', err);
      }
      try {
        await wipeRuntimeHome();
      } catch (err) {
        log.warn('[action-handlers] failed to wipe CAIRNLY_RUNTIME_HOME; continuing', err);
      }
      try {
        await wipeRuntimeData();
      } catch (err) {
        log.warn('[action-handlers] failed to wipe runtime data dir; continuing', err);
      }
      app.relaunch();
      app.exit(0);
      // We won't actually return — the process is exiting — but TS wants a value.
      return { ok: true, dismissIssue: true, message: 'Restarting…' };
    },
  };

  return Object.freeze(handlers);
}

/**
 * Convenience: dispatch one action by id, with structured error fallback.
 * Used by the IPC handler so the renderer sees a typed result instead of an
 * unhandled rejection if a handler throws.
 */
export async function dispatchAction(
  registry: Readonly<Record<AppIssueActionId, ActionHandler>>,
  id: AppIssueActionId,
  ctx: ActionHandlerContext,
): Promise<AppIssueActionResult> {
  const handler = registry[id];
  if (!handler) return { ok: false, error: `Unknown action: ${id}` };
  try {
    return await handler(ctx);
  } catch (err) {
    log.error(`[action-handlers] ${id} failed`, err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
