import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from '@tanstack/react-router';
import { ArrowLeftIcon, ArrowRightIcon, CheckIcon, LoaderIcon } from 'lucide-react';
import type { ActionMessage } from '../types';
import { Button } from '@/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/ui/select';
import { changeAppLanguage } from '@/lib/i18n';
import { getElectronAPI } from '@/lib/rpc';
import { useUser } from '@/providers/host-state-provider';
import { useCloudAccount } from '@/providers/cloud-account';
import { shouldUseCustomTitleBar } from '@/shell/custom-title-bar';
import { useDesktopTitleBarSlot } from '@/shell/desktop-titlebar-slot';
import {
  useRendererPreferencesStore,
  type UiLanguagePreference,
} from '@/state/preferences-store';
import type {
  OnboardingActionId,
  OnboardingItemId,
  OnboardingItemStatus,
  OnboardingSession,
} from '@/lib/rpc';
import { cn } from '@/lib/utils';
import { getOnboardingStepRenderer } from '../registry';
import {
  localizeOnboardingMessage,
  onboardingStepLabel,
} from '../lib/localize-onboarding';
import { settle } from '@/lib/settle';

type OnboardingPageProps = {
  preview?: boolean;
  returnTo?: string;
};

function OnboardingLanguageSwitch({ titlebar = false }: { titlebar?: boolean }) {
  const { t } = useTranslation('onboarding');
  const { t: ts } = useTranslation('settings');
  const language = useRendererPreferencesStore((state) => state.language);
  const setLanguage = useRendererPreferencesStore((state) => state.setLanguage);

  const handleLanguageChange = useCallback(
    (value: string) => {
      const next: UiLanguagePreference = value === 'en' || value === 'zh-CN' ? value : 'auto';
      setLanguage(next);
      void changeAppLanguage(next);
    },
    [setLanguage],
  );

  return (
    <div
      className={cn(
        'flex items-center gap-2',
        titlebar
          ? 'text-sidebar-foreground/75'
          : 'absolute right-4 top-4 z-20 rounded-md border border-border/50 bg-background/80 px-2 py-1.5 shadow-xs backdrop-blur-sm',
      )}
    >
      <span className={cn(
        'text-xs font-medium',
        titlebar ? 'text-sidebar-foreground/70' : 'text-muted-foreground',
      )}>
        {t('language')}
      </span>
      <Select value={language} onValueChange={handleLanguageChange}>
        <SelectTrigger
          className={cn(
            'h-7 px-2 text-xs shadow-none',
            titlebar
              ? 'w-31 border-sidebar-border/60 bg-sidebar-accent/60 text-sidebar-foreground'
              : 'w-35 border-border/60 bg-background/70',
          )}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end">
          <SelectItem value="auto">{ts('language_auto')}</SelectItem>
          <SelectItem value="en">{ts('language_en')}</SelectItem>
          <SelectItem value="zh-CN">{ts('language_zh_cn')}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

export function OnboardingPage({ preview = false, returnTo }: OnboardingPageProps) {
  const { t } = useTranslation('onboarding');
  const navigate = useNavigate();
  const customTitleBar = shouldUseCustomTitleBar();
  const user = useUser();
  const [session, setSession] = useState<OnboardingSession | null>(null);
  const [stepIndex, setStepIndex] = useState(0);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [terminalCommand, setTerminalCommand] = useState<string | null>(null);
  const [terminalKey, setTerminalKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [actionMessage, setActionMessage] = useState<ActionMessage | null>(null);
  const completingOnboarding = useRef(false);

  const loadSession = useCallback(async () => {
    const next = await getElectronAPI().getOnboardingSession({ preview });
    setSession(next);
    const renderable = next.steps.filter((s) => getOnboardingStepRenderer(s.id) !== null);
    setStepIndex((current) => Math.min(current, Math.max(renderable.length - 1, 0)));
    setLoading(false);
  }, [preview]);

  useEffect(() => {
    void loadSession();
  }, [loadSession]);

  // Refresh the session when the local user loads or Cairnly Cloud connects
  // (OAuth callback). Without this, the cached session keeps stale item status.
  const cloudAccount = useCloudAccount();
  const sessionIdentity = `${user?.id ?? ''}:${cloudAccount?.id ?? ''}`;
  const prevIdentity = useRef(sessionIdentity);
  useEffect(() => {
    if (prevIdentity.current !== sessionIdentity) {
      void loadSession();
    }
    prevIdentity.current = sessionIdentity;
  }, [sessionIdentity, loadSession]);

  const renderableSteps = useMemo(
    () => (session?.steps ?? []).filter((s) => getOnboardingStepRenderer(s.id) !== null),
    [session],
  );
  const currentStep = renderableSteps[stepIndex] ?? null;
  const renderer = currentStep ? getOnboardingStepRenderer(currentStep.id) : null;
  const currentStepLabel = currentStep ? onboardingStepLabel(currentStep, t) : t('loading');
  const titlebarSlot = useMemo(
    () => (
      customTitleBar
        ? {
            title: currentStepLabel,
            titleLabel: currentStepLabel,
            right: <OnboardingLanguageSwitch titlebar />,
          }
        : null
    ),
    [customTitleBar, currentStepLabel],
  );
  const titlebarContent = useDesktopTitleBarSlot(titlebarSlot);

  const currentItems = useMemo(() => {
    if (!session || !currentStep) return [];
    return session.items.filter((item) => currentStep.itemIds.includes(item.id));
  }, [currentStep, session]);

  const goHome = useCallback(() => {
    if (returnTo === '/developer') {
      navigate({ to: '/developer' });
      return;
    }
    navigate({ to: '/workspace' });
  }, [navigate, returnTo]);

  const completeAndGoHome = useCallback(async () => {
    if (completingOnboarding.current) return;
    completingOnboarding.current = true;
    try {
      await getElectronAPI().completeOnboarding();
      goHome();
    } catch (error) {
      completingOnboarding.current = false;
      setActionMessage({
        ok: false,
        message: error instanceof Error
          ? localizeOnboardingMessage(error.message, t) ?? error.message
          : t('message_finish_failed'),
        at: Date.now(),
      });
    }
  }, [goHome, t]);

  useEffect(() => {
    if (preview || !session?.canComplete || !user) return;
    void completeAndGoHome();
  }, [completeAndGoHome, preview, session?.canComplete, user]);

  const onRunAction = useCallback(async (
    itemId: OnboardingItemId,
    actionId: OnboardingActionId | string,
    payload?: Record<string, unknown>,
  ) => {
    if (preview && actionId !== 'check') {
      setActionMessage({ ok: false, message: t('message_preview_no_actions'), at: Date.now() });
      return;
    }
    const key = `${itemId}:${actionId}`;
    setBusyAction(key);
    const settled = await settle(async () => {
      const result = await getElectronAPI().runOnboardingAction({
        itemId,
        actionId,
        payload,
        preview,
      });
      if (result.terminalCommand) {
        setTerminalCommand(result.terminalCommand);
        setTerminalKey((value) => value + 1);
      }
      if (result.session) setSession(result.session);
      setActionMessage({ ok: result.ok, message: result.message, at: Date.now() });
    });
    setBusyAction(null);
    if (!settled.ok) throw settled.error;
  }, [preview, t]);

  const onMarkItem = useCallback(async (
    itemId: OnboardingItemId,
    status: OnboardingItemStatus,
    metadata?: Record<string, unknown>,
  ) => {
    if (preview) {
      setActionMessage({ ok: false, message: t('message_preview_no_progress'), at: Date.now() });
      return;
    }
    const next = await getElectronAPI().markOnboardingItem({ itemId, status, metadata });
    setSession(next);
  }, [preview, t]);

  const previous = useCallback(() => {
    setActionMessage(null);
    setStepIndex((value) => Math.max(value - 1, 0));
  }, []);

  const skipCurrentStep = useCallback(async () => {
    if (!currentStep) return;
    const skippable = currentItems.filter((item) => !item.required && item.status === 'pending');
    if (!preview) {
      let nextSession = session;
      for (const item of skippable) {
        nextSession = await getElectronAPI().markOnboardingItem({ itemId: item.id, status: 'skipped' });
      }
      if (nextSession) setSession(nextSession);
    }
    setStepIndex((value) => Math.min(value + 1, renderableSteps.length - 1));
  }, [currentItems, currentStep, preview, session, renderableSteps.length]);

  const next = useCallback(async () => {
    if (!session) return;
    if (stepIndex < renderableSteps.length - 1) {
      setActionMessage(null);
      setStepIndex((value) => value + 1);
      return;
    }
    if (preview) {
      goHome();
      return;
    }
    if (!session.canComplete) {
      setActionMessage({ ok: false, message: t('message_runtime_required'), at: Date.now() });
      return;
    }
    await completeAndGoHome();
  }, [completeAndGoHome, goHome, preview, session, stepIndex, renderableSteps.length, t]);

  if (loading || !session || !currentStep || !renderer) {
    return (
      <div className="flex h-full items-center justify-center bg-background">
        {titlebarContent}
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderIcon size="1em" className="animate-spin" />
          {t('loading')}
        </div>
      </div>
    );
  }

  const StepComponent = renderer.component;
  const totalSteps = renderableSteps.length;
  const isFirst = stepIndex === 0;
  const isLast = stepIndex === totalSteps - 1;
  const currentStepBlocked = currentItems.some((item) => item.required && item.status !== 'complete');
  const continueDisabled = !preview && (
    Boolean(busyAction)
    || currentStepBlocked
    || (isLast && !session.canComplete)
  );
  const canSkip = currentItems.some((item) => !item.required && item.status === 'pending')
    && !currentItems.some((item) => item.required && item.status !== 'complete');

  return (
    <div className="relative flex h-full items-center justify-center overflow-hidden bg-muted/20">
      {titlebarContent}
      <div className="relative z-10 mx-6 flex h-[clamp(32rem,88vh,44rem)] w-[clamp(36rem,72vw,46rem)] flex-col overflow-hidden rounded-lg border border-edge bg-background shadow-elevation-2">
        {!customTitleBar ? <OnboardingLanguageSwitch /> : null}

        <main className="min-h-0 min-w-0 flex-1 overflow-y-auto">
          <div className="m-auto w-full max-w-xl px-10 py-8 lg:px-14 lg:py-10">
            <StepComponent
              session={session}
              step={currentStep}
              items={currentItems}
              preview={preview}
              busyAction={busyAction}
              terminalCommand={terminalCommand}
              terminalKey={terminalKey}
              actionMessage={actionMessage}
              onRunAction={onRunAction}
              onMarkItem={onMarkItem}
              onRefresh={loadSession}
            />
          </div>
        </main>

        <footer className="flex shrink-0 items-center justify-between border-t border-border/50 bg-muted/10 px-5 py-3.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={previous}
            disabled={isFirst || (!preview && Boolean(busyAction))}
            className="gap-1.5 text-muted-foreground"
          >
            <ArrowLeftIcon className="size-3.5" />
            {t('back')}
          </Button>

          <div className="flex items-center gap-1.5">
            {preview && (
              <span className="mr-2 rounded-full bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning">
                {t('preview')}
              </span>
            )}
            {canSkip && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => void skipCurrentStep()}
                disabled={!preview && Boolean(busyAction)}
                className="text-muted-foreground"
              >
                {t('skip')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              onClick={() => void next()}
              disabled={continueDisabled}
              className="gap-1.5"
            >
              {isLast ? (
                <>
                  {preview ? t('return') : t('get_started')}
                  <CheckIcon className="size-3.5" />
                </>
              ) : (
                <>
                  {t('continue')}
                  <ArrowRightIcon className="size-3.5" />
                </>
              )}
            </Button>
          </div>
        </footer>
      </div>
    </div>
  );
}
