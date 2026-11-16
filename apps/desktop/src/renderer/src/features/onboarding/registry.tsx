import type { JSX } from 'react';
import { LogInIcon, TerminalIcon } from 'lucide-react';
import type { IconType } from 'react-icons';
import type { OnboardingItemId, OnboardingStepId } from '@/lib/rpc';
import type { OnboardingStepComponentProps } from './types';
import { RuntimeStep } from './steps/RuntimeStep';
import { LoginStep } from './steps/LoginStep';

export type OnboardingStepRenderer = {
  id: OnboardingStepId;
  icon: IconType;
  component: (props: OnboardingStepComponentProps) => JSX.Element | null;
};

const RENDERERS: Partial<Record<OnboardingStepId, OnboardingStepRenderer>> = {
  runtime: {
    id: 'runtime',
    icon: TerminalIcon,
    component: RuntimeStep,
  },
  login: {
    id: 'login',
    icon: LogInIcon,
    component: LoginStep,
  },
};

export const ONBOARDING_SERVICE_SCREENS: Partial<Record<OnboardingItemId, OnboardingStepId>> = {
  'runtime-ready': 'runtime',
  'account-login': 'login',
};

export function getOnboardingStepRenderer(stepId: OnboardingStepId): OnboardingStepRenderer | null {
  return RENDERERS[stepId] ?? null;
}
