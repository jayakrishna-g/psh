import { useTranslation } from 'react-i18next';
import { CheckIcon } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { OnboardingStep, OnboardingStepId } from '@/lib/rpc';
import { getOnboardingStepRenderer } from '../registry';
import { onboardingStepLabel } from '../lib/localize-onboarding';

type OnboardingStepperProps = {
  steps: OnboardingStep[];
  currentStepId: OnboardingStepId;
  onSelect: (index: number) => void;
};

export function OnboardingStepper({ steps, currentStepId, onSelect }: OnboardingStepperProps) {
  const { t } = useTranslation('onboarding');
  const currentIndex = steps.findIndex((step) => step.id === currentStepId);
  return (
    <nav className="flex flex-col gap-1">
      {steps.map((step, index) => {
        const renderer = getOnboardingStepRenderer(step.id);
        if (!renderer) return null;
        const Icon = renderer.icon;
        const active = step.id === currentStepId;
        const done = step.status === 'complete' || index < currentIndex;
        return (
          <button
            key={step.id}
            type="button"
            className={cn(
              'flex h-9 items-center gap-2 rounded-md px-2 text-left text-sm transition-colors',
              active
                ? 'state-selected text-sidebar-accent-foreground'
                : 'text-sidebar-foreground/70 hover:bg-hover',
            )}
            onClick={() => onSelect(index)}
          >
            <Icon size="1em" />
            <span className="flex-1 truncate">{onboardingStepLabel(step, t)}</span>
            {done && <CheckIcon size="1em" className="text-success" />}
          </button>
        );
      })}
    </nav>
  );
}
