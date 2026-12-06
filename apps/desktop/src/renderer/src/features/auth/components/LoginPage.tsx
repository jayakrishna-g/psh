import React, { useCallback, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from '@tanstack/react-router';
import {
  ArrowRightIcon,
  CheckIcon,
  CircleAlertIcon,
  LoaderIcon,
  LogInIcon,
  ShieldCheckIcon,
  SparklesIcon,
  WifiOffIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import { Card, CardContent } from '@/ui/card';
import {
  postMessage,
  useAppLifecyclePhase,
  useAuthFlow,
  useConnectivityStatus,
  useGatewayReachable,
  useRuntimeError,
  useRuntimeUrl,
  useRuntimeStatus,
  useRuntimeSetupProgress,
} from '@/providers/host-state-provider';
import { useCloudAccount } from '@/providers/cloud-account';
import { getElectronAPI } from '@/lib/rpc';
import { runtimeStartupDescriptionKey } from '@/lib/runtime-startup-copy';
import {
  isNetworkError,
  loginAvailability,
  loginFlowErrorMessage,
  shouldForceFreshLogin,
} from '@/features/auth/login-state';
import {
  connectivityState,
} from '@/features/connectivity/connectivity-state';

/**
 * Full-page "Connect to Cairnly Cloud" screen (the `/login` route). Cairnly Cloud is
 * optional: nothing navigates here automatically, and the user can always
 * continue without connecting.
 */
export function LoginPage({ isLoggingIn }: { isLoggingIn?: boolean }) {
  const { t } = useTranslation('auth');
  const { t: tOnboarding } = useTranslation('onboarding');
  const navigate = useNavigate();
  const runtimeStatus = useRuntimeStatus();
  const runtimeSetupProgress = useRuntimeSetupProgress();
  const activityKey = runtimeStartupDescriptionKey(runtimeSetupProgress.startupPhase);
  const runtimeError = useRuntimeError();
  const runtimeUrl = useRuntimeUrl();
  const user = useCloudAccount();
  const authFlow = useAuthFlow();
  const connectivity = useConnectivityStatus();
  const gatewayReachable = useGatewayReachable();
  const connectivityKey = connectivityState(connectivity, gatewayReachable, 'auth');
  const lifecyclePhase = useAppLifecyclePhase();
  const loginMode = loginAvailability({
    runtimeReady: runtimeStatus === 'ready' && Boolean(runtimeUrl),
    gatewayReachable,
    connectivityState: connectivityKey,
    authFlowStatus: authFlow.status,
  });
  const authFlowActive = loginMode === 'active';
  const connectivityBlocked = loginMode === 'checking_connectivity'
    || loginMode === 'network_offline'
    || loginMode === 'network_access_blocked'
    || loginMode === 'internet_unreachable'
    || loginMode === 'service_unreachable';
  const waitingForLogin = !connectivityBlocked && (isLoggingIn ?? authFlowActive);
  const setupActive = loginMode === 'runtime_required';
  const hasRuntimeError = runtimeStatus === 'error';
  const serviceUnavailable = !hasRuntimeError && connectivityBlocked;
  const authNeedsRetry = loginMode === 'retry';
  const authFailureMessage = loginFlowErrorMessage(authFlow);
  const showBusy = !hasRuntimeError && !serviceUnavailable && (setupActive || waitingForLogin);
  const pastInstalling = lifecyclePhase === 'runtime_starting' || lifecyclePhase === 'runtime_ready' || lifecyclePhase === 'authenticated';
  const pastStarting = lifecyclePhase === 'runtime_ready' || lifecyclePhase === 'authenticated' || runtimeStatus === 'ready';
  const setupSteps = [
    {
      label: t('setup_prepare_app'),
      done: lifecyclePhase !== 'uninitialized',
      active: false,
    },
    {
      label: t('setup_installing_runtime'),
      done: pastInstalling,
      active: lifecyclePhase === 'runtime_installing',
    },
    {
      label: t('setup_starting_runtime'),
      done: pastStarting,
      active: lifecyclePhase === 'runtime_starting',
    },
    {
      label: t('setup_logging_in'),
      done: Boolean(user),
      active: runtimeStatus === 'ready' && !user,
    },
  ];
  const completeSteps = setupSteps.filter((step) => step.done).length;
  const progressPercent = Math.round((completeSteps / setupSteps.length) * 100);
  const connectivityStatusLabel = t(`connectivity_${connectivityKey}_status`);
  const connectivityTitle = t(`connectivity_${connectivityKey}_title`);
  const connectivityDescription = t(`connectivity_${connectivityKey}_desc`);
  const statusLabel = hasRuntimeError
    ? t('status_runtime_attention')
    : setupActive
    ? t('status_preparing_runtime')
    : serviceUnavailable
    ? connectivityStatusLabel
    : waitingForLogin
    ? t('status_waiting_browser_signin')
    : authNeedsRetry
    ? t('status_signin_attention')
    : t('status_ready_signin');
  const title = hasRuntimeError
    ? t('title_runtime_attention')
    : setupActive
    ? t('title_setting_up')
    : serviceUnavailable
    ? connectivityTitle
    : authNeedsRetry
    ? authFlow.status === 'timeout' ? t('title_signin_timed_out') : t('title_signin_failed')
    : t('title_sign_in');
  const actionLabel = hasRuntimeError
    ? t('action_try_again')
    : setupActive
    ? t('action_preparing_runtime')
    : waitingForLogin
    ? t('action_waiting_signin')
    : authNeedsRetry
    ? t('action_sign_in_again')
    : t('action_sign_in');
  const actionDisabled = !hasRuntimeError && (setupActive || waitingForLogin);
  const loginRequestedRef = useRef(false);

  useEffect(() => {
    if (!waitingForLogin && !setupActive) {
      loginRequestedRef.current = false;
    }
  }, [waitingForLogin, setupActive]);

  useEffect(() => {
    if (runtimeStatus === 'ready' && user) {
      navigate({ to: '/workspace' });
    }
  }, [navigate, runtimeStatus, user]);

  const handleLogin = useCallback(() => {
    if (loginRequestedRef.current) return;
    if (hasRuntimeError) {
      loginRequestedRef.current = true;
      void getElectronAPI().ensureAppRuntime()
        .catch(() => { /* Main publishes the actionable startup error. */ })
        .finally(() => { loginRequestedRef.current = false; });
      return;
    }
    if (waitingForLogin || setupActive) return;
    loginRequestedRef.current = true;
    if (!runtimeUrl) {
      void getElectronAPI().ensureAppRuntime();
      loginRequestedRef.current = false;
      return;
    }
    postMessage({
      type: 'login',
      force: shouldForceFreshLogin(authFlow.status),
    });
  }, [authFlow.status, hasRuntimeError, runtimeUrl, setupActive, waitingForLogin]);

  return (
    <main className="relative min-h-screen overflow-hidden bg-background text-foreground">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-80"
        style={{
          backgroundImage: [
            'linear-gradient(to right, color-mix(in srgb, var(--border) 12%, transparent) 1px, transparent 1px)',
            'linear-gradient(to bottom, color-mix(in srgb, var(--border) 8%, transparent) 1px, transparent 1px)',
            'linear-gradient(145deg, color-mix(in srgb, var(--primary) 12%, transparent), transparent 28%, var(--background) 72%)',
          ].join(', '),
          backgroundSize: '56px 56px, 56px 56px, 100% 100%',
        }}
      />
      <div className="relative z-10 flex min-h-screen items-center justify-center px-6 py-10 sm:px-10">
        <div className="w-full max-w-[440px]">
          <div className="mb-5 flex items-center justify-center gap-2 text-muted-foreground">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-border/70 bg-card/70 text-primary shadow-xs">
              <SparklesIcon className="h-4 w-4" />
            </span>
            <span className="text-sm font-semibold tracking-[0.18em] text-foreground/80">{t('brand_short')}</span>
          </div>

          <Card className="overflow-hidden rounded-lg border-border/70 bg-card/90 shadow-2xl shadow-black/25 backdrop-blur-xl">
            <CardContent className="p-0">
              <div className="border-b border-border/70 px-7 py-6">
                <div className="mb-5 flex items-center justify-between gap-4">
                  <div className="flex h-12 w-12 items-center justify-center rounded-lg border border-border/70 bg-background text-primary">
                    {showBusy ? (
                      <LoaderIcon className="h-6 w-6 animate-spin text-primary" />
                    ) : hasRuntimeError ? (
                      <CircleAlertIcon className="h-6 w-6 text-destructive" />
                    ) : serviceUnavailable ? (
                      <WifiOffIcon className="h-6 w-6 text-warning" />
                    ) : authNeedsRetry ? (
                      <CircleAlertIcon className="h-6 w-6 text-destructive" />
                    ) : (
                      <LogInIcon className="h-6 w-6" />
                    )}
                  </div>
                  <div className="flex items-center gap-2 rounded-md border border-border/70 bg-background/70 px-2.5 py-1.5 text-xs text-muted-foreground">
                    {hasRuntimeError || authNeedsRetry ? (
                      <CircleAlertIcon className="h-3.5 w-3.5 text-destructive" />
                    ) : serviceUnavailable ? (
                      <WifiOffIcon className="h-3.5 w-3.5 text-warning" />
                    ) : (
                      <ShieldCheckIcon className="h-3.5 w-3.5 text-success" />
                    )}
                    <span>{statusLabel}</span>
                  </div>
                </div>

                <h1 className="text-xl font-semibold leading-tight text-foreground">
                  {title}
                </h1>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">
                  {hasRuntimeError
                    ? (runtimeError?.split('\n\n')[0] || t('runtime_start_error'))
                    : setupActive
                    ? (activityKey ? tOnboarding(activityKey) : t('preparing_runtime_desc'))
                    : serviceUnavailable
                    ? connectivityDescription
                    : waitingForLogin
                    ? t('finish_browser_signin_desc')
                    : authNeedsRetry
                    ? authFailureMessage && isNetworkError(authFailureMessage)
                      ? t('signin_network_error_desc')
                      : authFailureMessage ?? t('signin_failed_desc')
                    : t('continue_account_desc')}
                </p>
                {setupActive && !hasRuntimeError && runtimeSetupProgress.delayed && (
                  <p className="mt-2 text-xs leading-5 text-muted-foreground" role="status">
                    {t('startup_delayed_desc')}
                  </p>
                )}
                {hasRuntimeError && runtimeError?.includes('\n\n') && (
                  <p className="mt-1 text-xs leading-5 text-muted-foreground/80">
                    {runtimeError.split('\n\n').slice(1).join('\n\n')}
                  </p>
                )}
              </div>

              <div className="space-y-5 px-7 py-6">
                {setupActive ? (
                  <div className="space-y-4">
                    <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-primary transition-all duration-300"
                        style={{ width: `${hasRuntimeError ? Math.max(progressPercent, 8) : progressPercent}%` }}
                      />
                    </div>
                    <div className="space-y-2.5 text-left">
                      {setupSteps.map((step) => (
                        <div key={step.label} className="flex items-center gap-3 text-sm">
                          <span className="flex h-6 w-6 items-center justify-center rounded-full border border-border bg-background">
                            {step.done ? (
                              <CheckIcon className="h-3.5 w-3.5 text-success" />
                            ) : step.active ? (
                              <LoaderIcon className="h-3.5 w-3.5 animate-spin text-primary" />
                            ) : (
                              <span className="h-1.5 w-1.5 rounded-full bg-muted-foreground/40" />
                            )}
                          </span>
                          <span className={step.done ? 'text-foreground' : 'text-muted-foreground'}>
                            {step.label}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : serviceUnavailable ? (
                  <div className="rounded-lg border border-warning/25 bg-warning/5 px-4 py-3 text-left">
                    <div className="flex items-start gap-3">
                      <WifiOffIcon className="mt-0.5 h-4 w-4 text-warning" />
                      <div>
                        <p className="text-sm font-medium text-foreground">{connectivityTitle}</p>
                        <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                          {connectivityDescription}
                        </p>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="rounded-lg border border-border/70 bg-background/70 px-4 py-3 text-left">
                    <div className="flex items-start gap-3">
                      <ShieldCheckIcon className="mt-0.5 h-4 w-4 text-success" />
                      <div>
                        <p className="text-sm font-medium text-foreground">{t('runtime_ready')}</p>
                        <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
                          {t('runtime_ready_desc')}
                        </p>
                      </div>
                    </div>
                  </div>
                )}

                {!serviceUnavailable && (
                  <Button
                    onClick={() => { void handleLogin(); }}
                    disabled={actionDisabled}
                    className="h-10 w-full justify-between px-4"
                  >
                    <span className="flex items-center gap-2">
                      {actionDisabled ? (
                        <LoaderIcon className="h-4 w-4 animate-spin" />
                      ) : hasRuntimeError || authNeedsRetry ? (
                        <CircleAlertIcon className="h-4 w-4" />
                      ) : (
                        <LogInIcon className="h-4 w-4" />
                      )}
                      {actionLabel}
                    </span>
                    {!actionDisabled && <ArrowRightIcon className="h-4 w-4" />}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => navigate({ to: '/workspace' })}
                  className="h-9 w-full"
                >
                  {t('continue_without_cloud')}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </main>
  );
}
