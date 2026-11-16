import { useTranslation } from 'react-i18next';
import { ArrowLeftIcon, ArrowRightIcon } from 'lucide-react';
import { Button } from '@/ui/button';

type StepFooterProps = {
  isFirst: boolean;
  isLast: boolean;
  canComplete: boolean;
  canSkip: boolean;
  preview: boolean;
  onPrevious: () => void;
  onNext: () => void;
  onSkip: () => void;
};

export function StepFooter({
  isFirst,
  isLast,
  canComplete,
  canSkip,
  preview,
  onPrevious,
  onNext,
  onSkip,
}: StepFooterProps) {
  const { t } = useTranslation('onboarding');
  return (
    <div className="flex items-center justify-between border-t border-border/50 pt-4">
      <Button type="button" variant="ghost" onClick={onPrevious} disabled={isFirst}>
        <ArrowLeftIcon size="1em" data-icon="inline-start" />
        {t('back')}
      </Button>
      <div className="flex items-center gap-2">
        {canSkip && (
          <Button type="button" variant="ghost" onClick={onSkip}>
            {t('skip')}
          </Button>
        )}
        <Button type="button" onClick={onNext} disabled={isLast && !preview && !canComplete}>
          {isLast ? (preview ? t('return') : t('go_home')) : t('next')}
          <ArrowRightIcon size="1em" data-icon="inline-end" />
        </Button>
      </div>
    </div>
  );
}
