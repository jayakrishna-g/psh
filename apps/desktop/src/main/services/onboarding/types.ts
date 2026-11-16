import type Store from 'electron-store';
import type {
  MarkOnboardingItemRequest,
  OnboardingAction,
  OnboardingActionId,
  OnboardingActionRequest,
  OnboardingActionResult,
  OnboardingItem,
  OnboardingItemId,
  OnboardingItemStatus,
  OnboardingStepId,
} from '../../../shared/onboarding-types.js';
import type { DesktopStoreSchema } from '../../config/store.js';
import type { SSHService } from '../../ssh/service.js';
import type { Orchestrator } from '../../workspaces/orchestrator.js';

export type OnboardingItemDefinition = {
  id: OnboardingItemId;
  stepId: OnboardingStepId;
  serviceId: string;
  label: string;
  description: string;
  required: boolean;
  experimental?: boolean;
};

export type OnboardingStepDefinition = {
  id: OnboardingStepId;
  label: string;
  description: string;
};

export type OnboardingServiceContext = {
  store: Store<DesktopStoreSchema>;
  sshService: SSHService;
  orchestrator: Orchestrator;
};

export type OnboardingItemStatusResult = {
  status: OnboardingItemStatus;
  detail?: string | null;
  error?: string | null;
  metadata?: Record<string, unknown>;
  actions?: OnboardingAction[];
};

export type OnboardingCapabilityService = {
  itemId: OnboardingItemId;
  getStatus(): Promise<OnboardingItemStatusResult>;
  getActions?(status: OnboardingItemStatusResult): Promise<OnboardingAction[]> | OnboardingAction[];
  runAction?(request: OnboardingActionRequest): Promise<OnboardingActionResult>;
};

export type RegisteredOnboardingItem = OnboardingItemDefinition & {
  service: OnboardingCapabilityService;
};

export type OnboardingActionRunner = (
  itemId: OnboardingItemId,
  actionId: OnboardingActionId | string,
  payload?: Record<string, unknown>,
) => Promise<OnboardingActionResult>;

export type OnboardingMarkItem = (request: MarkOnboardingItemRequest) => Promise<OnboardingItem>;
