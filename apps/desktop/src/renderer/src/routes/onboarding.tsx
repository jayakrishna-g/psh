import { createFileRoute } from '@tanstack/react-router';
import { OnboardingPage } from '@/features/onboarding/components/OnboardingPage';

type OnboardingSearch = {
  preview?: string;
  returnTo?: string;
};

export const Route = createFileRoute('/onboarding')({
  validateSearch: (search: Record<string, unknown>): OnboardingSearch => ({
    preview: typeof search.preview === 'string' ? search.preview : undefined,
    returnTo: typeof search.returnTo === 'string' ? search.returnTo : undefined,
  }),
  component: function OnboardingRoute() {
    const search = Route.useSearch();
    return (
      <OnboardingPage
        preview={search.preview === '1' || search.preview === 'true'}
        returnTo={search.returnTo}
      />
    );
  },
});
