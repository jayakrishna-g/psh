import { useTranslation } from 'react-i18next';
import {
  CheckIcon,
  LoaderIcon,
  LogInIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  WifiOffIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import {
  postMessage,
  useAuthFlow,
  useConnectivityStatus,
  useGatewayReachable,
  useRuntimeStatus,
  useRuntimeUrl,
} from '@/providers/host-state-provider';
import { useCloudAccount, useCloudAvailable } from '@/providers/cloud-account';
import {
  isNetworkError,
  loginAvailability,
  loginFlowErrorMessage,
} from '@/features/auth/login-state';
import {
  connectivityState,
} from '@/features/connectivity/connectivity-state';
import type { OnboardingStepComponentProps } from '../types';

/**
 * Optional "Connect to Cairnly Cloud" step. Cairnly works without an account; the
 * cloud only adds hosted models, sharing, feedback and the store.
 */
export function LoginStep({ items }: OnboardingStepComponentProps) {
  const { t } = useTranslation('onboarding');
  const user = useCloudAccount();
  const cloudAvailable = useCloudAvailable();
  const authFlow = useAuthFlow();
  const connectivity = useConnectivityStatus();
  const gatewayReachable = useGatewayReachable();
  const runtimeStatus = useRuntimeStatus();
  const runtimeUrl = useRuntimeUrl();
  const item = items.find((candidate) => candidate.id === 'account-login');

  if (!item) return null;

  const runtimeReady = runtimeStatus === 'ready' && Boolean(runtimeUrl);
  const connectivityKey = connectivityState(connectivity, gatewayReachable, 'auth');
  const availability = loginAvailability({
    runtimeReady,
    gatewayReachable,
    connectivityState: connectivityKey,
    authFlowStatus: authFlow.status,
  });
  const isFlowActive = availability === 'active';
  const hasRetryableFailure = availability === 'retry';
  const errorMessage = loginFlowErrorMessage(authFlow);
  const connectivityBlocked = availability === 'checking_connectivity'
    || availability === 'network_offline'
    || availability === 'network_access_blocked'
    || availability === 'internet_unreachable'
    || availability === 'service_unreachable';

  if (user) {
    return (
      <div className="flex flex-col items-center gap-4 py-6 text-center">
        <div className="flex size-16 items-center justify-center rounded-full bg-success/10 text-success">
          <ShieldCheckIcon className="size-8" />
        </div>
        <div>
          <div className="text-base font-semibold">{t('you_are_signed_in')}</div>
          <div className="mt-1 text-sm text-muted-foreground">
            {t('signed_in_welcome', { name: user.name || user.username || user.email || t('fallback_user') })}
          </div>
        </div>
      </div>
    );
  }

  if (runtimeReady && !cloudAvailable) {
    return (
      <div className="flex flex-col items-center gap-3 py-6 text-center">
        <div className="text-sm font-medium">{t('cloud_not_available')}</div>
        <div className="max-w-sm text-sm text-muted-foreground">{t('cloud_optional_hint')}</div>
      </div>
    );
  }

  return (
    <div className="flex flex-col items-center gap-5 py-4 text-center">
      <div className="max-w-sm text-sm text-muted-foreground">{t('cloud_optional_hint')}</div>
      {availability === 'runtime_required' ? (
        <>
          <div className="flex size-14 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <LoaderIcon className="size-7 animate-spin" />
          </div>
          <div>
            <div className="text-sm font-medium">{t('hang_on')}</div>
            <div className="mt-1 text-sm text-muted-foreground">
              {t('runtime_not_ready_login')}
            </div>
          </div>
        </>
      ) : connectivityBlocked ? (
        <>
          <div className="flex size-14 items-center justify-center rounded-full bg-warning/10 text-warning">
            {connectivityKey === 'checking'
              ? <LoaderIcon className="size-7 animate-spin" />
              : <WifiOffIcon className="size-7" />}
          </div>
          <div className="max-w-sm">
            <div className="text-sm font-medium">
              {t(`connectivity_${connectivityKey}_title`)}
            </div>
            <div className="mt-1 text-sm leading-6 text-muted-foreground">
              {t(`connectivity_${connectivityKey}_desc`)}
            </div>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <LoaderIcon className="size-3.5 animate-spin" />
            {t('checking_connectivity')}
          </div>
        </>
      ) : hasRetryableFailure ? (
        <>
          <div className="flex size-14 items-center justify-center rounded-full bg-destructive/10 text-destructive">
            <ShieldAlertIcon className="size-7" />
          </div>
          <div className="max-w-sm">
            <div className="text-sm font-medium">
              {authFlow.status === 'timeout' ? t('sign_in_timed_out') : t('sign_in_failed')}
            </div>
            <div className="mt-1 text-sm text-muted-foreground">
              {errorMessage && isNetworkError(errorMessage)
                ? t('signin_network_error')
                : errorMessage ?? t('sign_in_failed')}
            </div>
          </div>
          <Button onClick={() => postMessage({ type: 'login', force: true })} className="mt-2">
            <LogInIcon size="1em" data-icon="inline-start" />
            {t('sign_in_again')}
          </Button>
        </>
      ) : (
        <>
          <div className="flex size-14 items-center justify-center rounded-full bg-primary/10 text-primary">
            {isFlowActive ? <LoaderIcon className="size-7 animate-spin" /> : <LogInIcon className="size-7" />}
          </div>
          <div className="max-w-sm">
            <div className="text-sm font-medium">
              {isFlowActive ? t('signing_in') : t('ready_when_you_are')}
            </div>
            <div className="mt-1 text-sm text-muted-foreground">
              {authFlow.status === 'starting_runtime'
                ? t('login_starting_runtime')
                : authFlow.status === 'waiting'
                  ? t('login_waiting_browser')
                  : t('login_ready_browser')}
            </div>
          </div>
          <Button
            onClick={() => postMessage({ type: 'login' })}
            disabled={isFlowActive}
            className="mt-2 h-11 w-full max-w-xs justify-between px-5"
          >
            <span className="flex items-center gap-2">
              {isFlowActive ? <LoaderIcon className="size-4 animate-spin" /> : <LogInIcon className="size-4" />}
              {authFlow.status === 'waiting'
                ? t('waiting_for_sign_in')
                : authFlow.status === 'opening_browser'
                  ? t('opening_browser')
                  : authFlow.status === 'starting_runtime'
                    ? t('preparing_runtime')
                    : t('sign_in_with_account')}
            </span>
            {!isFlowActive && <CheckIcon className="size-4 opacity-40" />}
          </Button>
        </>
      )}
    </div>
  );
}
