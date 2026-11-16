export type FeatureTour = {
  id: string;
  version: number;
  title: string;
  description: string;
};

export const FEATURE_TOURS: FeatureTour[] = [
  {
    id: 'desktop-onboarding-v1',
    version: 1,
    title: 'Desktop onboarding',
    description: 'First-run runtime startup and sign-in.',
  },
];
