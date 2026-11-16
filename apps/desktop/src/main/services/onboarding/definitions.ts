import type { OnboardingItemDefinition, OnboardingStepDefinition } from './types.js';

export const ONBOARDING_STEPS: OnboardingStepDefinition[] = [
  {
    id: 'runtime',
    label: 'Starting Runtime',
    description: "We'll start the local runtime on your machine.",
  },
  {
    id: 'login',
    label: 'Login',
    description: "Sign in with your account so we can connect this desktop session.",
  },
];

export const ONBOARDING_ITEMS: OnboardingItemDefinition[] = [
  {
    id: 'runtime-ready',
    stepId: 'runtime',
    serviceId: 'runtime',
    label: 'Runtime',
    description: "We're starting the local runtime.",
    required: true,
  },
  {
    id: 'account-login',
    stepId: 'login',
    serviceId: 'account-login',
    label: 'Account',
    description: "We'll open a browser window so you can sign in securely.",
    required: true,
  },
];
