import type {
  OnboardingItem,
  OnboardingItemId,
  OnboardingItemProgress,
  OnboardingItemStatus,
  OnboardingSession,
  OnboardingState,
  OnboardingStep,
  OnboardingStepId,
  OnboardingStepStatus,
  OnboardingTourState,
} from '../../../shared/onboarding-types.js';
import { ONBOARDING_ITEMS, ONBOARDING_STEPS } from './definitions.js';
import type { OnboardingItemDefinition, OnboardingItemStatusResult } from './types.js';

export const ONBOARDING_SCHEMA_VERSION = 3;

const ITEM_DEFINITIONS_BY_ID = new Map(ONBOARDING_ITEMS.map((item) => [item.id, item]));
const VALID_ITEM_IDS = new Set(ONBOARDING_ITEMS.map((item) => item.id));
const VALID_STEP_IDS = new Set(ONBOARDING_STEPS.map((step) => step.id));

function nowIso(): string {
  return new Date().toISOString();
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') result[key] = item;
  }
  return result;
}

function toursFrom(value: unknown): OnboardingTourState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { seen: {}, completed: {}, resetAt: null };
  }
  const record = value as Partial<OnboardingTourState>;
  return {
    seen: stringRecord(record.seen),
    completed: stringRecord(record.completed),
    resetAt: typeof record.resetAt === 'string' ? record.resetAt : null,
  };
}

function validStepIds(value: unknown): OnboardingStepId[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is OnboardingStepId => (
    typeof item === 'string' && VALID_STEP_IDS.has(item as OnboardingStepId)
  ));
}

function validItemStatus(value: unknown): OnboardingItemStatus | null {
  if (
    value === 'pending'
    || value === 'complete'
    || value === 'skipped'
    || value === 'failed'
    || value === 'blocked'
  ) {
    return value;
  }
  return null;
}

function metadataFrom(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return { ...value };
}

export function createItemProgress(
  definition: OnboardingItemDefinition,
  status: OnboardingItemStatus,
  options: {
    error?: string | null;
    metadata?: Record<string, unknown>;
    updatedAt?: string;
  } = {},
): OnboardingItemProgress {
  return {
    stepId: definition.stepId,
    required: definition.required,
    status,
    updatedAt: options.updatedAt ?? nowIso(),
    error: options.error ?? null,
    metadata: options.metadata ?? {},
  };
}

export function shouldUseStoredOnboardingItemStatus(
  definition: OnboardingItemDefinition,
  stored: OnboardingItemProgress | undefined,
  liveStatus: OnboardingItemStatus,
): boolean {
  if (!stored) return false;
  if (liveStatus === 'complete') return false;
  if (definition.required) return false;
  return stored.status === 'complete' || stored.status === 'skipped' || stored.status === 'failed';
}

export function mergeOnboardingItemProgress(
  definition: OnboardingItemDefinition,
  stored: OnboardingItemProgress | undefined,
  live: OnboardingItemStatusResult,
): OnboardingItemProgress {
  const useStoredStatus = shouldUseStoredOnboardingItemStatus(definition, stored, live.status);
  const status = useStoredStatus
    ? stored?.status ?? live.status
    : live.status;
  const storedMetadata = stored?.metadata ?? {};
  const liveMetadata = live.metadata ?? {};
  const metadata = useStoredStatus
    ? { ...liveMetadata, ...storedMetadata }
    : { ...storedMetadata, ...liveMetadata };
  if (live.status === 'complete') {
    delete metadata.actionId;
    delete metadata.message;
  }
  return createItemProgress(definition, status, {
    updatedAt: stored?.updatedAt ?? nowIso(),
    error: status === 'failed'
      ? live.error ?? stored?.error ?? null
      : status === stored?.status
        ? stored.error
        : live.error ?? null,
    metadata,
  });
}

export function shouldPersistMergedOnboardingItemProgress(
  definition: OnboardingItemDefinition,
  stored: OnboardingItemProgress | undefined,
  live: OnboardingItemStatusResult,
  merged: OnboardingItemProgress,
): boolean {
  if (live.status === 'complete') return true;
  if (!definition.required) return false;
  return stored?.status === 'complete' && merged.status !== 'complete';
}

export function createDefaultOnboardingState(): OnboardingState {
  return {
    schemaVersion: ONBOARDING_SCHEMA_VERSION,
    completedAt: null,
    items: {},
    tours: {
      seen: {},
      completed: {},
      resetAt: null,
    },
    updatedAt: nowIso(),
  };
}

export function createCompletedOnboardingState(options: {
  optionalStatus?: 'complete' | 'skipped';
  tours?: OnboardingTourState;
  completedAt?: string | null;
} = {}): OnboardingState {
  const updatedAt = nowIso();
  const optionalStatus = options.optionalStatus ?? 'skipped';
  const items: OnboardingState['items'] = {};
  for (const definition of ONBOARDING_ITEMS) {
    const status = definition.required ? 'complete' : optionalStatus;
    items[definition.id] = createItemProgress(definition, status, { updatedAt });
  }
  return {
    ...createDefaultOnboardingState(),
    completedAt: options.completedAt ?? updatedAt,
    items,
    tours: options.tours ?? {
      seen: {},
      completed: {},
      resetAt: null,
    },
    updatedAt,
  };
}

function migrateLegacyStepState(record: Record<string, unknown>, completedAt: string | null): OnboardingState['items'] {
  const items: OnboardingState['items'] = {};
  const completedSteps = validStepIds(record.completedSteps);
  const skippedSteps = validStepIds(record.skippedSteps);
  const updatedAt = typeof record.updatedAt === 'string' ? record.updatedAt : nowIso();

  for (const definition of ONBOARDING_ITEMS) {
    if (completedSteps.includes(definition.stepId)) {
      items[definition.id] = createItemProgress(definition, 'complete', { updatedAt });
    } else if (skippedSteps.includes(definition.stepId)) {
      items[definition.id] = createItemProgress(
        definition,
        definition.required ? 'pending' : 'skipped',
        { updatedAt },
      );
    }
  }

  if (completedAt) {
    for (const definition of ONBOARDING_ITEMS) {
      if (items[definition.id]) continue;
      items[definition.id] = createItemProgress(
        definition,
        definition.required ? 'complete' : 'skipped',
        { updatedAt },
      );
    }
  }

  return items;
}

function normalizeStoredItems(value: unknown): OnboardingState['items'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const items: OnboardingState['items'] = {};
  for (const [key, item] of Object.entries(value)) {
    if (!VALID_ITEM_IDS.has(key as OnboardingItemId)) continue;
    const definition = ITEM_DEFINITIONS_BY_ID.get(key as OnboardingItemId);
    if (!definition || !item || typeof item !== 'object' || Array.isArray(item)) continue;
    const record = item as Partial<OnboardingItemProgress>;
    const status = validItemStatus(record.status);
    if (!status) continue;
    items[key as OnboardingItemId] = createItemProgress(definition, status, {
      updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : nowIso(),
      error: typeof record.error === 'string' ? record.error : null,
      metadata: metadataFrom(record.metadata),
    });
  }
  return items;
}

export function normalizeOnboardingState(raw: unknown): OnboardingState {
  const defaults = createDefaultOnboardingState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;

  const record = raw as Record<string, unknown>;
  const completedAt = typeof record.completedAt === 'string' ? record.completedAt : null;
  const storedItems = normalizeStoredItems(record.items);
  const legacyItems = migrateLegacyStepState(record, completedAt);
  const items = Object.keys(storedItems).length > 0 ? storedItems : legacyItems;

  return {
    schemaVersion: ONBOARDING_SCHEMA_VERSION,
    completedAt,
    items,
    tours: toursFrom(record.tours),
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : defaults.updatedAt,
  };
}

export function setOnboardingItemProgress(
  state: OnboardingState,
  definition: OnboardingItemDefinition,
  status: OnboardingItemStatus,
  options: {
    error?: string | null;
    metadata?: Record<string, unknown>;
  } = {},
): OnboardingState {
  const updatedAt = nowIso();
  return {
    ...state,
    items: {
      ...state.items,
      [definition.id]: createItemProgress(definition, status, {
        error: options.error,
        metadata: options.metadata,
        updatedAt,
      }),
    },
    updatedAt,
  };
}

function stepStatusFor(items: OnboardingItem[]): OnboardingStepStatus {
  if (items.some((item) => item.required && item.status !== 'complete')) return 'blocked';
  if (items.some((item) => item.status === 'failed')) return 'failed';
  if (items.every((item) => item.status === 'complete' || item.status === 'skipped')) return 'complete';
  return 'pending';
}

export function deriveOnboardingSession(
  state: OnboardingState,
  items: OnboardingItem[],
): OnboardingSession {
  const blockingItemIds = items
    .filter((item) => item.required && item.status !== 'complete')
    .map((item) => item.id);

  const steps: OnboardingStep[] = ONBOARDING_STEPS.map((step) => {
    const stepItems = items.filter((item) => item.stepId === step.id);
    return {
      ...step,
      required: stepItems.some((item) => item.required),
      status: stepStatusFor(stepItems),
      itemIds: stepItems.map((item) => item.id),
    };
  });

  return {
    state,
    steps,
    items,
    canComplete: blockingItemIds.length === 0,
    blockingItemIds,
    completedAt: state.completedAt,
    updatedAt: state.updatedAt,
  };
}

export function clearOnboardingCompletionIfBlocked(
  state: OnboardingState,
  _items: OnboardingItem[],
): OnboardingState {
  // Once the user has completed onboarding, don't revoke it when a
  // required item's live status regresses (e.g. runtime restarting,
  // token expired).  Those conditions are handled by the normal app
  // flow (login redirect, runtime health banner, etc.).
  return state;
}

export function createCompletionState(state: OnboardingState, force: boolean): OnboardingState {
  const updatedAt = nowIso();
  const items = { ...state.items };
  for (const definition of ONBOARDING_ITEMS) {
    const current = items[definition.id];
    if (definition.required || force) {
      const status = definition.required
        ? 'complete'
        : current?.status === 'complete'
          ? 'complete'
          : 'skipped';
      items[definition.id] = createItemProgress(definition, status, {
        updatedAt,
        metadata: current?.metadata,
      });
    }
  }
  return {
    ...state,
    completedAt: updatedAt,
    items,
    updatedAt,
  };
}
