import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Info, SquareMenuIcon } from 'lucide-react';
import { runtimeJson } from 'cairnly-runtime-bindings/api';
import {
  InternalWorkspaceRuntimeContext, useExperimentalFeature, useRuntimeUrl, useUser,
} from '@/providers/host-state-provider';
import { useDefaults } from '@/features/settings/lib/defaults-store';
import { resolveValidLlmId, useStoreLlms } from '@/features/chat/hooks/use-llm-registry';
import { ChatShell } from '@/features/chat/components/chat-shell/chat-shell';
import { Button } from '@/ui/button';
import { PageHeader } from '@/ui/page-header';
import { CoordinatorAvatar } from './coordinator-avatar';
import { CoordinatorIntroDialog, useCoordinatorIntro } from './coordinator-intro';
import { openManager, type ManagerSettings } from './api';
import { useSpaceQueryTarget } from '@/features/spaces/use-space-query-target';
import { useActiveChatStore } from '@/state/active-chat-store';
import { ManagerDetailsCard } from './ManagerDetailsCard';

export function ManagerPage() {
  const { t } = useTranslation('chat');
  const enabled = useExperimentalFeature('manager_thread');
  const runtimeUrl = useRuntimeUrl();
  const user = useUser();
  const defaults = useDefaults();
  const client = useQueryClient();
  const { verifiedLlms: llms } = useStoreLlms(runtimeUrl);
  const { accountId, space, connected, assertCurrent, isCurrent } = useSpaceQueryTarget(runtimeUrl);
  const llmId = resolveValidLlmId(llms, defaults.llmId);
  const userKey = user?.id ?? user?.email ?? user?.open_id;
  const settings = useQuery({
    queryKey: ['manager-settings', runtimeUrl, userKey],
    queryFn: () => runtimeJson<ManagerSettings>(runtimeUrl!, '/api/manager/settings'),
    enabled: Boolean(enabled && runtimeUrl && userKey), staleTime: 30_000,
  });
  const session = useQuery({
    queryKey: ['manager-session', runtimeUrl, userKey, llmId, space?.id, space?.generation],
    queryFn: async ({ signal }) => {
      assertCurrent(signal);
      const session = await openManager(runtimeUrl!, llmId!, 'auto');
      assertCurrent(signal);
      return session;
    },
    enabled: Boolean(enabled && connected && runtimeUrl && userKey && llmId && settings.data?.enabled),
    staleTime: 30_000, refetchOnMount: 'always', refetchOnWindowFocus: false, retry: 1,
  });
  const intro = useCoordinatorIntro(enabled && session.data
    ? { workspaceId: session.data.workspace_id, chatId: session.data.chat_id } : null);
  const binding = useMemo(() => enabled && connected && session.data && accountId && space && runtimeUrl
    ? { workspaceId: session.data.workspace_id, runtimeUrl, accountId,
      spaceId: space.id, generation: space.generation, isCurrent }
    : null, [accountId, connected, enabled, isCurrent, runtimeUrl, session.data, space]);
  const [details, setDetails] = useState<{ open: boolean; toggle: () => void } | null>(null);
  const onDetailsChange = useCallback((open: boolean, toggle: () => void) => setDetails({ open, toggle }), []);
  if (!enabled) return <div className="p-8 text-sm text-muted-foreground">{t('manager_enable_settings')}</div>;
  const error = session.error ?? settings.error;
  return (
    <div className="flex h-full w-full min-h-0 flex-col bg-background" data-manager-page>
      <PageHeader title={t('manager_title')} description={t('manager_subtitle')} action={<>
        {details && <Button size="icon-sm" variant="ghost" aria-pressed={details.open} data-manager-details-toggle
          className={details.open ? 'bg-hover text-foreground' : undefined} aria-label={t('chat_details')}
          title={t('chat_details')} onClick={details.toggle}>
          <SquareMenuIcon aria-hidden />
        </Button>}
        <Button size="icon-sm" variant="ghost" aria-label={t('manager_intro_open')} title={t('manager_intro_open')}
          data-coordinator-intro-open onClick={() => intro.setOpen(true)}>
          <Info aria-hidden />
        </Button>
      </>} />
      <CoordinatorIntroDialog open={intro.open} onOpenChange={intro.setOpen} />
      {error && <div role="alert" className="flex shrink-0 items-center gap-3 border-b px-5 py-2 text-sm text-destructive">
        <p className="min-w-0 flex-1">{t('manager_refresh_failed')}</p>
        <Button size="sm" variant="ghost" onClick={() => {
          void client.invalidateQueries({ queryKey: ['manager-settings', runtimeUrl] });
          void client.invalidateQueries({ queryKey: ['manager-session', runtimeUrl] });
        }}>{t('manager_retry')}</Button>
      </div>}
      <main className="min-h-0 min-w-0 flex-1" aria-label={t('manager_conversation')}>
        {session.data && binding && isCurrent() ? (
          <InternalWorkspaceRuntimeContext.Provider value={binding}>
            <ManagerConversation key={`${binding.accountId}:${binding.spaceId}:${binding.generation}`}
              workspaceId={session.data.workspace_id} chatId={session.data.chat_id}
              onDetailsChange={onDetailsChange} detailsCard={<ManagerDetailsCard runtimeUrl={binding.runtimeUrl} />} />
          </InternalWorkspaceRuntimeContext.Provider>
        ) : <div role="status" className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
          {!userKey ? t('manager_sign_in') : !runtimeUrl ? t('manager_connect_runtime') : !llmId ? t('manager_select_model')
            : settings.data?.enabled === false ? t('manager_enable_settings') : t('manager_opening')}
        </div>}
      </main>
    </div>
  );
}

function ManagerConversation({ workspaceId, chatId, detailsCard, onDetailsChange }: {
  workspaceId: string; chatId: string; detailsCard: ReactNode;
  onDetailsChange: (open: boolean, toggle: () => void) => void;
}) {
  useEffect(() => {
    useActiveChatStore.getState().setActive(workspaceId, chatId);
    return () => {
      const active = useActiveChatStore.getState();
      if (active.workspaceId === workspaceId && active.chatId === chatId) active.setActive(null, null);
    };
  }, [workspaceId, chatId]);
  return <ChatShell workspaceId={workspaceId} chatId={chatId} showHeader={false} emptyState={<ManagerWelcome />}
    detailsCard={detailsCard} onDetailsChange={onDetailsChange} />;
}

function ManagerWelcome() {
  const { t } = useTranslation('chat');
  return (
    <div className="flex min-h-[min(45vh,360px)] flex-col items-center justify-center px-6 text-center">
      <CoordinatorAvatar className="mb-4 size-14 rounded-2xl" />
      <h2 className="text-base font-medium tracking-tight">{t('manager_welcome_title')}</h2>
      <p className="mt-2 max-w-sm text-sm leading-relaxed text-muted-foreground">{t('manager_welcome_description')}</p>
    </div>
  );
}
