import type {
  OnboardingActionId,
  OnboardingItem,
  OnboardingItemId,
  OnboardingItemStatus,
  OnboardingSession,
  OnboardingStep,
} from '@/lib/rpc';

export type OnboardingRunAction = (
  itemId: OnboardingItemId,
  actionId: OnboardingActionId | string,
  payload?: Record<string, unknown>,
) => Promise<void>;

export type OnboardingMarkItem = (
  itemId: OnboardingItemId,
  status: OnboardingItemStatus,
  metadata?: Record<string, unknown>,
) => Promise<void>;

export type ActionMessage = {
  ok: boolean;
  message: string;
  /** Timestamp so repeated identical messages still trigger transitions. */
  at: number;
};

export type OnboardingStepComponentProps = {
  session: OnboardingSession;
  step: OnboardingStep;
  items: OnboardingItem[];
  preview: boolean;
  busyAction: string | null;
  terminalCommand: string | null;
  terminalKey: number;
  /** Last action result — shown inline instead of as a toast. */
  actionMessage: ActionMessage | null;
  onRunAction: OnboardingRunAction;
  onMarkItem: OnboardingMarkItem;
  onRefresh: () => Promise<void>;
};
