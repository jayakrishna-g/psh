import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CheckIcon,
  CircleAlertIcon,
  LoaderIcon,
  RefreshCwIcon,
  ScrollTextIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import { Progress } from '@/ui/progress';
import { cn } from '@/lib/utils';
import { runtimeStartupDescriptionKey } from '@/lib/runtime-startup-copy';
import { useAppLifecyclePhase, useRuntimeSetupProgress } from '@/providers/host-state-provider';
import type { OnboardingStepComponentProps } from '../types';
import { InlineActionMessage } from '../components/InlineActionMessage';
import { localizeOnboardingMessage } from '../lib/localize-onboarding';
import {
  RUNTIME_PROGRESS_STAGES,
  runtimeProgressModel,
  type RuntimeProgressStage,
  type RuntimeSetupPhase,
} from './runtime-progress';

const STAGE_COPY_KEYS: Record<RuntimeProgressStage, { title: string; description: string }> = {
  preparing: {
    title: 'setup_progress_preparing_title',
    description: 'setup_progress_preparing_desc',
  },
  included_files: {
    title: 'setup_progress_included_files_title',
    description: 'setup_progress_included_files_desc',
  },
  starting: {
    title: 'setup_progress_starting_title',
    description: 'setup_progress_starting_desc',
  },
  final_checks: {
    title: 'setup_progress_final_checks_title',
    description: 'setup_progress_final_checks_desc',
  },
};

function BrandSetupMark({ complete, failed }: { complete: boolean; failed: boolean }) {
  return (
    <div className="relative flex size-24 items-center justify-center" aria-hidden>
      <div
        className={cn(
          'relative flex size-16 items-center justify-center rounded-lg border bg-background shadow-xs',
          complete && 'border-success/30 text-success',
          failed && 'border-destructive/30 text-destructive',
          !complete && !failed && 'border-border text-foreground',
        )}
      >
        <span className="text-xl font-semibold tracking-normal">Z</span>
      </div>
      <div
        className={cn(
          'absolute -bottom-1 flex size-7 items-center justify-center rounded-full border bg-background shadow-xs',
          complete && 'border-success/30 text-success',
          failed && 'border-destructive/30 text-destructive',
          !complete && !failed && 'border-primary/25 text-primary',
        )}
      >
        {complete ? (
          <CheckIcon className="size-4" />
        ) : failed ? (
          <CircleAlertIcon className="size-4" />
        ) : (
          <LoaderIcon className="size-4 animate-spin" />
        )}
      </div>
    </div>
  );
}

export function RuntimeStep({
  items,
  busyAction,
  actionMessage,
  onRunAction,
  onRefresh,
}: OnboardingStepComponentProps) {
  const { t } = useTranslation('onboarding');
  const item = items.find((candidate) => candidate.id === 'runtime-ready');
  const lifecyclePhase = useAppLifecyclePhase();
  const runtimeSetupProgress = useRuntimeSetupProgress();
  const setupTriggered = useRef(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [rebuildConfirmOpen, setRebuildConfirmOpen] = useState(false);

  const itemComplete = item?.status === 'complete';
  const itemFailed = item?.status === 'failed';
  const rebuildAction = item?.actions.find((action) => action.id === 'rebuild-database');
  const setupBusy = busyAction === 'runtime-ready:setup';
  const rebuildBusy = busyAction === 'runtime-ready:rebuild-database';

  useEffect(() => {
    if (setupTriggered.current || !item || itemComplete) return;
    setupTriggered.current = true;
    void onRunAction(item.id, 'setup');
  }, [item, itemComplete, onRunAction]);

  useEffect(() => {
    if (lifecyclePhase === 'runtime_ready' || lifecyclePhase === 'authenticated') {
      void onRefresh();
    }
  }, [lifecyclePhase, onRefresh]);

  if (!item) return null;

  const runtimePhase: RuntimeSetupPhase = itemComplete
    ? 'ready'
    : itemFailed
      ? 'failed'
      : runtimeSetupProgress.phase;
  const progress = runtimeProgressModel(runtimePhase, Boolean(itemComplete));
  const currentStage = progress.status === 'working'
    ? RUNTIME_PROGRESS_STAGES[progress.currentStageIndex]
    : null;
  const currentStageCopy = currentStage ? STAGE_COPY_KEYS[currentStage] : null;
  const title = progress.status === 'ready'
    ? t('setup_progress_ready_title')
    : progress.status === 'failed'
      ? t('setup_progress_failed_title')
      : t(currentStageCopy!.title);
  const activityKey = runtimeStartupDescriptionKey(runtimeSetupProgress.startupPhase);
  const body = progress.status === 'ready'
    ? t('setup_progress_ready_desc')
    : progress.status === 'failed'
      ? t('setup_progress_failed_desc')
      : t(activityKey ?? currentStageCopy!.description);
  const errorDetail = item.status === 'failed' && item.detail
    ? localizeOnboardingMessage(item.detail, t) ?? item.detail
    : null;
  const actionErrorDetail = actionMessage && !actionMessage.ok
    ? localizeOnboardingMessage(actionMessage.message, t) ?? actionMessage.message
    : null;
  const runtimeFailureDetail = runtimePhase === 'failed'
    ? errorDetail ?? actionErrorDetail ?? runtimeSetupProgress.message ?? body
    : null;

  return (
    <div className="mx-auto flex min-h-104 w-full max-w-md flex-col items-center justify-center gap-6 py-8 text-center">
      <BrandSetupMark complete={Boolean(itemComplete)} failed={Boolean(itemFailed)} />

      <div className="space-y-2">
        <h1 className="text-lg font-semibold tracking-normal text-foreground">{title}</h1>
        <p className="mx-auto max-w-sm text-sm leading-6 text-muted-foreground" role="status">{body}</p>
        {progress.status === 'working' && runtimeSetupProgress.delayed && (
          <p className="mx-auto max-w-sm text-xs leading-5 text-muted-foreground">
            {t('startup_delayed_desc')}
          </p>
        )}
      </div>

      <div className="w-full max-w-xs space-y-2">
        <Progress
          value={progress.progressValue}
          className={cn(
            'h-1.5 bg-muted',
            itemComplete && '[&>div]:bg-success',
            itemFailed && '[&>div]:bg-destructive',
            progress.status === 'working' && '[&>div]:animate-pulse',
          )}
          aria-label={t('setup_progress_aria')}
        />
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>
            {progress.status === 'working'
              ? t('setup_progress_step', { current: progress.currentStep, total: progress.totalSteps })
              : progress.status === 'ready'
                ? t('setup_progress_complete')
                : t('setup_progress_attention')}
          </span>
          <span>{progress.status === 'working' ? t('working') : progress.status === 'ready' ? t('complete') : t('failed')}</span>
        </div>
      </div>

      <ol className="w-full max-w-xs space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3 text-left">
        {RUNTIME_PROGRESS_STAGES.map((stage, index) => {
          const stageComplete = progress.status === 'ready' || index < progress.currentStageIndex;
          const stageCurrent = progress.status === 'working' && index === progress.currentStageIndex;
          return (
            <li
              key={stage}
              className={cn(
                'flex min-h-7 items-center gap-2.5 rounded-md px-2 text-sm',
                stageCurrent && 'bg-background font-medium text-foreground shadow-xs',
                stageComplete && 'text-foreground',
                !stageComplete && !stageCurrent && 'text-muted-foreground/60',
              )}
            >
              <span className={cn(
                'flex size-5 shrink-0 items-center justify-center rounded-full border',
                stageComplete && 'border-success/40 bg-success/10 text-success',
                stageCurrent && 'border-primary/30 bg-primary/10 text-primary',
                !stageComplete && !stageCurrent && 'border-border/60 text-muted-foreground/40',
              )}>
                {stageComplete ? (
                  <CheckIcon className="size-3" />
                ) : stageCurrent ? (
                  <LoaderIcon className="size-3 animate-spin" />
                ) : (
                  <span className="size-1 rounded-full bg-current" />
                )}
              </span>
              <span>{t(STAGE_COPY_KEYS[stage].title)}</span>
            </li>
          );
        })}
      </ol>

      {currentStage === 'included_files' && (
        <p className="max-w-sm text-xs leading-5 text-muted-foreground">
          {t('setup_progress_included_files_hint')}
        </p>
      )}

      {runtimeFailureDetail && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          onClick={() => setDetailsOpen(true)}
          className="gap-1.5 text-muted-foreground"
        >
          <ScrollTextIcon className="size-3.5" />
          {t('runtime_view_details')}
        </Button>
      )}

      {actionMessage?.ok && <InlineActionMessage message={actionMessage} />}

      {itemFailed && (
        <div className="flex flex-wrap justify-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={setupBusy || rebuildBusy}
            onClick={() => {
              setupTriggered.current = false;
              void onRunAction(item.id, 'setup');
            }}
            className="gap-1.5"
          >
            <RefreshCwIcon className={cn('size-3.5', setupBusy && 'animate-spin')} />
            {t('retry')}
          </Button>
          {rebuildAction && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={setupBusy || rebuildBusy}
              onClick={() => setRebuildConfirmOpen(true)}
              className="gap-1.5 border-destructive/40 text-destructive hover:text-destructive"
            >
              <RefreshCwIcon className={cn('size-3.5', rebuildBusy && 'animate-spin')} />
              {t('runtime_rebuild_action')}
            </Button>
          )}
        </div>
      )}

      <Dialog open={detailsOpen} onOpenChange={setDetailsOpen}>
        <DialogContent className="flex h-[min(72vh,34rem)] max-w-3xl flex-col gap-3">
          <DialogHeader>
            <DialogTitle>{t('runtime_failure_details_title')}</DialogTitle>
            <DialogDescription>
              {t('runtime_failure_details_desc')}
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-hidden rounded-md border border-border/60 bg-background">
            {runtimeFailureDetail ? (
              <pre className="h-full overflow-auto whitespace-pre-wrap wrap-break-word px-3 py-3 font-mono text-xs leading-5 text-foreground">
                {runtimeFailureDetail}
              </pre>
            ) : (
              <div className="px-3 py-4 text-xs text-muted-foreground">{t('runtime_failure_details_empty')}</div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={rebuildConfirmOpen}
        onOpenChange={(open) => {
          if (!rebuildBusy) setRebuildConfirmOpen(open);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('runtime_rebuild_confirm_title')}</DialogTitle>
            <DialogDescription className="space-y-3 pt-2 text-left leading-6">
              <span className="block">{t('runtime_rebuild_confirm_body')}</span>
              <span className="block font-medium text-destructive">
                {t('runtime_rebuild_confirm_losses')}
              </span>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={rebuildBusy}
              onClick={() => setRebuildConfirmOpen(false)}
            >
              {t('runtime_rebuild_cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={rebuildBusy}
              onClick={() => {
                void onRunAction(item.id, 'rebuild-database', { confirmed: true })
                  .finally(() => setRebuildConfirmOpen(false));
              }}
            >
              {rebuildBusy ? t('runtime_rebuild_working') : t('runtime_rebuild_confirm_button')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
