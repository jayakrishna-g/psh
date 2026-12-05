import { app } from 'electron';
import { Mutex } from 'async-mutex';
import { statSync } from 'node:fs';
import type Store from 'electron-store';
import type { AppLifecycleNotification } from '../../../shared/app-lifecycle-notifications.js';
import type {
  CompleteOnboardingRequest,
  MarkOnboardingItemRequest,
  OnboardingActionRequest,
  OnboardingActionResult,
  OnboardingItem,
  OnboardingItemId,
  OnboardingItemProgress,
  OnboardingItemStatus,
  OnboardingSession,
  OnboardingState,
} from '../../../shared/onboarding-types.js';
import type { DesktopStoreSchema } from '../../config/store.js';
import type { SSHService } from '../../ssh/service.js';
import type { Orchestrator } from '../../workspaces/orchestrator.js';
import { ONBOARDING_ITEMS } from './definitions.js';
import { createRegisteredOnboardingItems } from './registry.js';
import {
  clearOnboardingCompletionIfBlocked,
  createCompletedOnboardingState,
  createCompletionState,
  createDefaultOnboardingState,
  deriveOnboardingSession,
  mergeOnboardingItemProgress,
  normalizeOnboardingState,
  setOnboardingItemProgress,
  shouldPersistMergedOnboardingItemProgress,
} from './state.js';
import type {
  OnboardingItemDefinition,
  OnboardingItemStatusResult,
  RegisteredOnboardingItem,
} from './types.js';
import { writeOnboardingLog } from './log.js';

type OnboardingServiceDeps = {
  store: Store<DesktopStoreSchema>;
  sshService: SSHService;
  orchestrator: Orchestrator;
};

type SessionOptions = {
  preview?: boolean;
};

const INSTALL_REPLACEMENT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

function nowIso(): string {
  return new Date().toISOString();
}

function hasExistingUse(store: Store<DesktopStoreSchema>): boolean {
  // `authenticatedUserId` is the local account id, set by any runtime start,
  // so it is not evidence of earlier use. Cloud sign-in never counts either.
  return (store.get('workspaces') ?? []).length > 0
    || (store.get('recentFolders') ?? []).length > 0;
}

function progressEqual(a: OnboardingItemProgress | undefined, b: OnboardingItemProgress | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function actionMessage(result: OnboardingActionResult): string {
  return result.message || (result.ok ? 'Done.' : 'Action failed.');
}

function actionPayloadSummary(payload: OnboardingActionRequest['payload']): Record<string, unknown> | null {
  if (!payload) return null;

  const summary: Record<string, unknown> = {
    keys: Object.keys(payload).sort(),
  };
  return summary;
}

/**
 * Reduce a full ``major.minor.patch`` version to ``major.minor``.
 *
 * The onboarding completion key is recorded as ``major.minor`` so that
 * patch releases (``1.0.0 → 1.0.1``) preserve completion. Major or minor
 * bumps re-run onboarding so genuinely new setup steps actually surface.
 */
function versionKey(): string {
  const raw = app.getVersion();
  const parts = raw.split('.');
  if (parts.length < 2) return raw;
  return `${parts[0]}.${parts[1]}`;
}

function currentInstallFingerprint(): string | null {
  if (!app.isPackaged) return null;
  try {
    // Intentional sync boundary: isVersionComplete is a synchronous lifecycle
    // predicate. This is one local stat compared against cached install state.
    const exePath = app.getPath('exe');
    const stat = statSync(exePath);
    const createdMs = Math.trunc(stat.birthtimeMs || stat.ctimeMs || stat.mtimeMs);
    return [
      `version=${app.getVersion()}`,
      `exe=${exePath}`,
      `size=${stat.size}`,
      `created=${createdMs}`,
    ].join('|');
  } catch {
    return null;
  }
}

function appUpdatedNotification(): AppLifecycleNotification {
  const version = app.getVersion();
  return {
    id: `app-updated:${version}`,
    kind: 'app-updated',
    version,
    createdAt: nowIso(),
  };
}

export class OnboardingService {
  /**
   * Serialises {@link complete}, {@link reset}, and {@link markItem} so the
   * read-modify-write cycle for ``onboarding`` + ``onboardingCompletedVersion``
   * in electron-store stays atomic. Without this, a fast-clicking user (or two
   * windows) could race the version stamp against an in-flight item completion.
   */
  private readonly mutex = new Mutex();
  private registeredItemsCache: RegisteredOnboardingItem[] | null = null;

  constructor(private readonly deps: OnboardingServiceDeps) {}

  private context() {
    return {
      store: this.deps.store,
      sshService: this.deps.sshService,
      orchestrator: this.deps.orchestrator,
    };
  }

  isVersionComplete(): boolean {
    const completedVersion = this.deps.store.get('onboardingCompletedVersion');
    if (!completedVersion) return false;
    // Match major.minor only — see {@link versionKey}.
    const stored = completedVersion.split('.').slice(0, 2).join('.');
    if (stored !== versionKey()) return false;

    const currentFingerprint = currentInstallFingerprint();
    if (!currentFingerprint) return true;

    const completedFingerprint = this.deps.store.get('onboardingInstallFingerprint');
    if (!completedFingerprint) {
      // Migration path for users who completed onboarding before install
      // fingerprints existed: trust their current install once, then enforce
      // reinstall detection on subsequent launches.
      this.deps.store.set('onboardingInstallFingerprint', currentFingerprint);
      this.deps.store.set('onboardingInstallReplacementExpectedAt', null);
      return true;
    }

    if (completedFingerprint === currentFingerprint) {
      this.deps.store.set('onboardingInstallReplacementExpectedAt', null);
      return true;
    }

    const expectedAt = this.deps.store.get('onboardingInstallReplacementExpectedAt');
    const expectedTs = expectedAt ? Date.parse(expectedAt) : Number.NaN;
    const replacementWasExpected =
      Number.isFinite(expectedTs) && Date.now() - expectedTs <= INSTALL_REPLACEMENT_GRACE_MS;
    this.deps.store.set('onboardingInstallReplacementExpectedAt', null);
    if (replacementWasExpected) {
      this.deps.store.set('onboardingInstallFingerprint', currentFingerprint);
      this.queueAppUpdatedNotification();
      return true;
    }

    return false;
  }

  markInstallReplacementExpected(): void {
    if (!app.isPackaged) return;
    this.deps.store.set('onboardingInstallReplacementExpectedAt', nowIso());
    writeOnboardingLog('info', 'onboarding.install_replacement_expected', {
      version: app.getVersion(),
    });
  }

  private queueAppUpdatedNotification(): void {
    const next = appUpdatedNotification();
    const pending = this.deps.store.get('pendingAppLifecycleNotification');
    if (pending?.id === next.id) return;
    this.deps.store.set('pendingAppLifecycleNotification', next);
    writeOnboardingLog('info', 'onboarding.app_updated_notification_queued', {
      version: next.version,
    });
  }

  getPendingAppLifecycleNotification(): AppLifecycleNotification | null {
    return this.deps.store.get('pendingAppLifecycleNotification') ?? null;
  }

  markAppLifecycleNotificationShown(id: string): void {
    const pending = this.deps.store.get('pendingAppLifecycleNotification');
    if (pending?.id !== id) return;
    this.deps.store.set('pendingAppLifecycleNotification', null);
    writeOnboardingLog('info', 'onboarding.app_lifecycle_notification_shown', {
      id,
      kind: pending.kind,
      version: pending.version,
    });
  }

  private readState(options: SessionOptions = {}): OnboardingState {
    if (this.isVersionComplete()) {
      const raw = this.deps.store.get('onboarding');
      if (!raw) return createCompletedOnboardingState({ optionalStatus: 'skipped' });
      const stored = normalizeOnboardingState(raw);
      return createCompletedOnboardingState({
        optionalStatus: 'skipped',
        tours: stored.tours,
        completedAt: stored.completedAt,
      });
    }

    const raw = this.deps.store.get('onboarding');
    if (!raw) {
      return createDefaultOnboardingState();
    }

    const state = normalizeOnboardingState(raw);
    if (!options.preview && JSON.stringify(state) !== JSON.stringify(raw)) {
      this.deps.store.set('onboarding', state);
    }
    return state;
  }

  getState(): OnboardingState {
    return this.readState();
  }

  private persistState(state: OnboardingState): OnboardingState {
    this.deps.store.set('onboarding', state);
    return state;
  }

  private registeredItems(): RegisteredOnboardingItem[] {
    this.registeredItemsCache ??= createRegisteredOnboardingItems(this.context());
    return this.registeredItemsCache;
  }

  private definitionFor(itemId: OnboardingItemId): OnboardingItemDefinition {
    const definition = ONBOARDING_ITEMS.find((item) => item.id === itemId);
    if (!definition) {
      throw new Error(`Unknown onboarding item "${itemId}".`);
    }
    return definition;
  }

  async getSession(options: SessionOptions = {}): Promise<OnboardingSession> {
    let state = this.readState(options);
    const registered = this.registeredItems();
    const items: OnboardingItem[] = [];
    let nextState = state;

    for (const item of registered) {
      let live: OnboardingItemStatusResult;
      try {
        live = await item.service.getStatus();
      } catch (error) {
        writeOnboardingLog('warn', 'onboarding.status.failed', {
          itemId: item.id,
          serviceId: item.serviceId,
          label: item.label,
          error,
        });
        live = {
          status: item.required ? 'failed' : 'pending',
          detail: 'Status check failed.',
          error: error instanceof Error ? error.message : String(error),
          metadata: {},
          actions: [],
        };
      }

      const stored = nextState.items[item.id];
      const merged = mergeOnboardingItemProgress(item, stored, live);
      if (
        !options.preview
        && shouldPersistMergedOnboardingItemProgress(item, stored, live, merged)
        && !progressEqual(stored, merged)
      ) {
        nextState = {
          ...nextState,
          items: {
            ...nextState.items,
            [item.id]: merged,
          },
          updatedAt: nowIso(),
        };
      }

      const visibleProgress = merged;

      const actions = live.actions ?? (await item.service.getActions?.(live)) ?? [];
      items.push({
        id: item.id,
        stepId: item.stepId,
        serviceId: item.serviceId,
        label: item.label,
        description: item.description,
        required: item.required,
        experimental: item.experimental ?? false,
        status: visibleProgress.status,
        detail: live.detail ?? null,
        error: visibleProgress.error,
        actions,
        metadata: visibleProgress.metadata,
        updatedAt: visibleProgress.updatedAt,
      });
    }

    if (!options.preview) {
      nextState = clearOnboardingCompletionIfBlocked(nextState, items);
    }

    if (!options.preview && nextState !== state) {
      state = this.persistState(nextState);
    } else if (!options.preview) {
      state = nextState;
    }

    return deriveOnboardingSession(state, items);
  }

  async runAction(request: OnboardingActionRequest): Promise<OnboardingActionResult> {
    const actionLogDetail = {
      itemId: request.itemId,
      actionId: request.actionId,
      preview: request.preview === true,
      payload: actionPayloadSummary(request.payload),
    };
    writeOnboardingLog('info', 'onboarding.action.start', actionLogDetail);

    const registered = this.registeredItems().find((item) => item.id === request.itemId);
    if (!registered) {
      const result = { ok: false, message: `Unknown onboarding item "${request.itemId}".` };
      writeOnboardingLog('warn', 'onboarding.action.result', { ...actionLogDetail, ...result });
      return result;
    }

    if (request.preview && request.actionId !== 'check') {
      const result = {
        ok: false,
        message: 'Preview mode does not run setup actions.',
        session: await this.getSession({ preview: true }),
      };
      writeOnboardingLog('warn', 'onboarding.action.result', {
        ...actionLogDetail,
        ok: result.ok,
        message: result.message,
      });
      return result;
    }

    if (!registered.service.runAction) {
      const result = { ok: false, message: `${registered.label} does not support actions.` };
      writeOnboardingLog('warn', 'onboarding.action.result', { ...actionLogDetail, ...result });
      return result;
    }

    let result: OnboardingActionResult;
    try {
      result = await registered.service.runAction(request);
    } catch (error) {
      writeOnboardingLog('error', 'onboarding.action.threw', {
        ...actionLogDetail,
        error,
      });
      result = {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }

    if (!request.preview && request.actionId !== 'check') {
      // Persist failure state directly. Success is NOT auto-marked anymore —
      // action handlers must call `markItem(...)` explicitly when they know
      // the work is durable.
      if (!result.ok) {
        await this.mutex.runExclusive(async () => {
          const current = this.readState();
          const status: OnboardingItemStatus = 'failed';
          this.persistState(setOnboardingItemProgress(current, registered, status, {
            error: actionMessage(result),
            metadata: {
              actionId: request.actionId,
              message: result.message,
            },
          }));
        });
      }
    }

    const session = await this.getSession({ preview: request.preview });
    const finalResult = {
      ...result,
      message: actionMessage(result),
      session,
      item: session.items.find((item) => item.id === request.itemId),
    };
    writeOnboardingLog(finalResult.ok ? 'info' : 'warn', 'onboarding.action.result', {
      ...actionLogDetail,
      ok: finalResult.ok,
      message: finalResult.message,
    });
    return finalResult;
  }

  async markItem(request: MarkOnboardingItemRequest): Promise<OnboardingSession> {
    const definition = this.definitionFor(request.itemId);
    await this.mutex.runExclusive(async () => {
      const current = this.readState();
      const next = setOnboardingItemProgress(current, definition, request.status, {
        error: request.error,
        metadata: request.metadata,
      });
      this.persistState(next);
    });
    writeOnboardingLog('info', 'onboarding.item.mark', {
      itemId: request.itemId,
      status: request.status,
      hasError: Boolean(request.error),
      metadataKeys: Object.keys(request.metadata ?? {}).sort(),
    });
    return this.getSession();
  }

  async complete(request: CompleteOnboardingRequest = {}): Promise<OnboardingState> {
    // Atomic transaction: validate + stamp version + clear items inside a
    // mutex so an in-flight `markItem` can't slip in between the validate and
    // the stamp. Without this, an item completion that lands in that gap is
    // discarded by the `set('onboarding', null)`, undoing the user's progress.
    writeOnboardingLog('info', 'onboarding.complete.start', { force: request.force === true });
    try {
      const final = await this.mutex.runExclusive(async () => {
        if (!request.force) {
          const session = await this.getSession();
          if (!session.canComplete) {
            throw new Error(`Onboarding cannot complete until required items are ready: ${session.blockingItemIds.join(', ')}`);
          }
        }
        // Re-read fresh state inside the lock — `getSession` released no
        // mutations, but defensive in case future helpers do.
        const current = this.readState();
        const final = createCompletionState(current, Boolean(request.force));
        this.deps.store.set('onboardingCompletedVersion', versionKey());
        this.deps.store.set('onboardingInstallFingerprint', currentInstallFingerprint());
        this.deps.store.set('onboardingInstallReplacementExpectedAt', null);
        this.deps.store.set('onboarding', null);
        return final;
      });
      writeOnboardingLog('info', 'onboarding.complete.done', {
        force: request.force === true,
      });
      return final;
    } catch (error) {
      writeOnboardingLog('error', 'onboarding.complete.failed', {
        force: request.force === true,
        error,
      });
      throw error;
    }
  }

  reset(): OnboardingState {
    // Reset is a destructive admin action — race-with-other-mutations is
    // not a concern here (the user explicitly chose to wipe progress).
    this.deps.store.set('onboardingCompletedVersion', null);
    this.deps.store.set('onboardingInstallFingerprint', null);
    this.deps.store.set('onboardingInstallReplacementExpectedAt', null);
    const next = createDefaultOnboardingState();
    this.deps.store.set('onboarding', next);
    writeOnboardingLog('info', 'onboarding.reset', {});
    return next;
  }

  markTourSeen(tourId: string, completed = false): OnboardingState {
    const current = this.readState();
    const seenAt = nowIso();
    const next: OnboardingState = {
      ...current,
      tours: {
        ...current.tours,
        seen: { ...current.tours.seen, [tourId]: seenAt },
        completed: completed
          ? { ...current.tours.completed, [tourId]: seenAt }
          : current.tours.completed,
      },
      updatedAt: seenAt,
    };
    this.deps.store.set('onboarding', next);
    writeOnboardingLog('info', 'onboarding.tour_seen', {
      tourId,
      completed,
    });
    return next;
  }

  resetTours(): OnboardingState {
    const current = this.readState();
    const next: OnboardingState = {
      ...current,
      tours: {
        seen: {},
        completed: {},
        resetAt: nowIso(),
      },
      updatedAt: nowIso(),
    };
    this.deps.store.set('onboarding', next);
    writeOnboardingLog('info', 'onboarding.tours_reset', {});
    return next;
  }
}
