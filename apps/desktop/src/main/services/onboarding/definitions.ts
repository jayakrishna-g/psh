import type { OnboardingItemDefinition, OnboardingStepDefinition } from './types.js';

export const ONBOARDING_STEPS: OnboardingStepDefinition[] = [
  {
    id: 'runtime',
    label: 'Starting Runtime',
    description: "We'll start the local runtime on your machine.",
  },
  {
    id: 'login',
    label: 'Cairnly Cloud',
    description: "Optionally connect to Cairnly Cloud for hosted models, sharing and the store.",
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
    label: 'Cairnly Cloud (optional)',
    description: "Connect to Cairnly Cloud now, or skip and connect later in Settings.",
    // Cairnly works without any account; the cloud only adds cloud features.
    required: false,
  },
];
