export type OnboardingStepId =
  | 'welcome'
  | 'clients'
  | 'runtime'
  | 'login'
  | 'extensions'
  | 'open'
  | 'theme';

export type OnboardingItemId =
  | 'welcome'
  | 'cairnly-cli'
  | 'vscode-extension'
  | 'gitlab-cli'
  | 'gitlab-login'
  | 'runtime-ready'
  | 'account-login'
  | 'theme-choice';

export type OnboardingItemStatus =
  | 'pending'
  | 'complete'
  | 'skipped'
  | 'failed'
  | 'blocked';

export type OnboardingStepStatus =
  | 'pending'
  | 'complete'
  | 'failed'
  | 'blocked';

export type OnboardingTourState = {
  seen: Record<string, string>;
  completed: Record<string, string>;
  resetAt: string | null;
};

export type OnboardingItemProgress = {
  stepId: OnboardingStepId;
  required: boolean;
  status: OnboardingItemStatus;
  updatedAt: string;
  error: string | null;
  metadata: Record<string, unknown>;
};

export type OnboardingState = {
  schemaVersion: number;
  completedAt: string | null;
  items: Partial<Record<OnboardingItemId, OnboardingItemProgress>>;
  tours: OnboardingTourState;
  updatedAt: string;
};

export type OnboardingActionKind =
  | 'check'
  | 'install'
  | 'terminal'
  | 'start'
  | 'mark';

export type OnboardingActionId =
  | 'check'
  | 'install'
  | 'login'
  | 'start'
  | 'complete'
  | 'skip';

export type OnboardingAction = {
  id: OnboardingActionId | string;
  label: string;
  kind: OnboardingActionKind;
  disabled?: boolean;
  reason?: string | null;
  command?: string | null;
  variant?: 'default' | 'outline' | 'ghost' | 'secondary';
};

export type OnboardingItem = {
  id: OnboardingItemId;
  stepId: OnboardingStepId;
  serviceId: string;
  label: string;
  description: string;
  required: boolean;
  experimental?: boolean;
  status: OnboardingItemStatus;
  detail: string | null;
  error: string | null;
  actions: OnboardingAction[];
  metadata: Record<string, unknown>;
  updatedAt: string;
};

export type OnboardingStep = {
  id: OnboardingStepId;
  label: string;
  description: string;
  required: boolean;
  status: OnboardingStepStatus;
  itemIds: OnboardingItemId[];
};

export type OnboardingSession = {
  state: OnboardingState;
  steps: OnboardingStep[];
  items: OnboardingItem[];
  canComplete: boolean;
  blockingItemIds: OnboardingItemId[];
  completedAt: string | null;
  updatedAt: string;
};

export type GetOnboardingSessionRequest = {
  preview?: boolean;
};

export type OnboardingActionRequest = {
  itemId: OnboardingItemId;
  actionId: OnboardingActionId | string;
  payload?: Record<string, unknown>;
  preview?: boolean;
};

export type OnboardingActionResult = {
  ok: boolean;
  message: string;
  item?: OnboardingItem;
  session?: OnboardingSession;
  terminalCommand?: string | null;
};

export type MarkOnboardingItemRequest = {
  itemId: OnboardingItemId;
  status: OnboardingItemStatus;
  error?: string | null;
  metadata?: Record<string, unknown>;
};

export type CompleteOnboardingRequest = {
  force?: boolean;
};
