import { useEffect, useRef, useState } from 'react';
import { useIsMutating, useMutation, useMutationState, useQuery } from '@tanstack/react-query';
import { Check, ChevronDown, Copy, FileText, Loader2, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { SpaceSummary } from '@shared/space-types';
import { useActiveSpace } from '@/providers/space-provider';
import { postMessage, useRuntimeError, useRuntimeSetupProgress, useRuntimeStatus, useUser } from '@/providers/host-state-provider';
import { useIssues } from '@/features/issues/issue-store';
import { IssueRecoveryActions } from '@/features/issues/IssueRecoveryActions';
import { isLocalRuntimeBlockingIssue } from '@/features/notifications/notification-rules';
import { getElectronAPI, type RemoteHostWithStatus } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import { useClipboard } from '@/hooks/use-clipboard';
import { Button } from '@/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { SshHostAuthenticationDialog } from '@/features/workspace/components/SshHostAuthenticationDialog';
import { useRemoteHostConnectionProgress } from '@/features/workspace/lib/remote-host-progress-store';
import { resolveRemoteWorkspaceConnectionStage } from '@/features/workspace/lib/remote-workspace-connection-state';
import { remoteRuntimeFailureCopy } from '@/features/workspace/lib/remote-runtime-failure-copy';
import { notificationCopy } from '@/features/notifications/notification-copy';
import { openConnectionLogInFilesPane } from '@/chat-dock/dock-actions';
import { SpaceIcon } from './SpaceIcon';
import { ForceRestartSpaceButton } from './ForceRestartSpaceButton';
import { useOptionalSpaceNavigation } from '../SpaceNavigationProvider';
import { SpaceConnectionSurface } from './SpaceConnectionSurface';

export function ActiveSpaceConnectionNotice() {
  const { activeSpace, isReady } = useActiveSpace();
  const navigation = useOptionalSpaceNavigation();
  if (!isReady) return null;
  return <SpaceConnectionNotice space={activeSpace} presentation="dialog" suppressed={navigation?.isConnectionPresented} />;
}

/** The same machine notice serves active pages and independently owned chat panes. */
export function SpaceConnectionNotice({ space, paneId, presentation = 'inline', suppressed = false }: {
  space: SpaceSummary; paneId?: string | null; presentation?: 'inline' | 'dialog' | 'banner'; suppressed?: boolean;
}) {
  const user = useUser();
  const accountId = user?.id ?? user?.email ?? user?.username ?? user?.open_id;
  if (!accountId) return null;
  if (space.kind === 'local') return <LocalMachineConnectionNotice key={JSON.stringify([accountId, space.id])} space={space} presentation={presentation} suppressed={suppressed} />;
  return <MachineConnectionNotice key={JSON.stringify([accountId, space.id])} accountId={accountId} space={space} paneId={paneId} presentation={presentation} suppressed={suppressed} />;
}

type NoticePresentation = { presentation: 'inline' | 'dialog' | 'banner'; suppressed: boolean };

function LocalMachineConnectionNotice({ space, presentation, suppressed }: { space: SpaceSummary } & NoticePresentation) {
  const { t } = useTranslation('sidebar');
  const status = useRuntimeStatus();
  const error = useRuntimeError();
  const progress = useRuntimeSetupProgress();
  const issues = useIssues();
  const [expanded, setExpanded] = useState(false);
  const busy = status === 'starting' || status === 'updating';
  const issue = !busy ? issues.find(isLocalRuntimeBlockingIssue) : undefined;
  // Successful live health supersedes historical issues. Neither an issue nor
  // saved presentation data can grant the machine a usable endpoint.
  if (space.connected && status === 'ready') return null;
  const failed = status === 'error' || Boolean(issue);
  const state = busy ? 'connecting' : failed ? 'failed' : 'disconnected';
  return <Collapsible open={expanded} onOpenChange={setExpanded}>
    <SpaceConnectionSurface presentation={presentation} suppressed={suppressed} state={state}
      title={t(busy ? 'space_connection_connecting' : failed ? 'space_connection_failed' : 'space_connection_offline', { name: space.name })}
      description={t('space_connection_local_hint')}
      icon={busy ? <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" /> : <SpaceIcon name={space.icon} strokeWidth={1.5} />}
      actions={<>
        <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>{t('space_connection_notice_details')}<ChevronDown aria-hidden data-icon="inline-end" /></CollapsibleTrigger>
        {!busy && !issue && <Button variant="outline" size="sm" onClick={() => postMessage({ type: 'restartRuntime' })}>
          <RefreshCw aria-hidden data-icon="inline-start" />{notificationCopy.runtime.restartRuntime}
        </Button>}
      </>}>
        {issue && <IssueRecoveryActions key={JSON.stringify([issue.id, issue.createdAt])} issue={issue} />}
        <CollapsibleContent>
          <div className="flex flex-col gap-2 pt-2 text-xs text-muted-foreground">
            {busy && progress?.message && <p className="wrap-break-word">{progress.message}</p>}
            {(issue?.message || error) && <p className="whitespace-pre-wrap wrap-break-word">{issue?.message || error}</p>}
            {issue?.requestId && <p className="break-all font-mono">{notificationCopy.runtime.requestIdPrefix}: {issue.requestId}</p>}
          </div>
        </CollapsibleContent>
    </SpaceConnectionSurface>
  </Collapsible>;
}

function MachineConnectionNotice({ accountId, space, paneId, presentation, suppressed }: { accountId: string; space: SpaceSummary; paneId?: string | null } & NoticePresentation) {
  const { t } = useTranslation('sidebar');
  const { connectSpace, forceRestartSpace, activatingSpaceId } = useActiveSpace();
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [authHost, setAuthHost] = useState<RemoteHostWithStatus | null>(null);
  const request = useRef(0);
  useEffect(() => () => { request.current += 1; }, []);
  useEffect(() => {
    // A verified replacement connection supersedes pending authentication UI,
    // including a lookup started by this notice before another control recovered.
    request.current += 1;
    setAuthHost(null);
  }, [space.connected, space.generation]);
  useEffect(() => {
    if (suppressed) { request.current += 1; setAuthHost(null); }
  }, [suppressed]);
  const mutationKey = ['connect-space', accountId, space.id];
  const connection = useMutation({ mutationKey, mutationFn: (_generation: number) => connectSpace(space.id), retry: false });
  const forceRestart = useMutation({ mutationKey: [...mutationKey, 'force'], mutationFn: forceRestartSpace, retry: false });
  const authentication = useMutation({
    mutationKey: [...mutationKey, 'authentication'], retry: false,
    mutationFn: async (_generation: number) => {
      const target = (await getElectronAPI().listRemoteHosts()).find(candidate => candidate.id === space.hostId);
      if (!target) throw new Error(t('space_connection_missing'));
      return target;
    },
  });
  const pending = useIsMutating({ mutationKey, predicate: mutation => {
    const variables = mutation.state.variables as number | { generation: number } | undefined;
    return (typeof variables === 'number' ? variables : variables?.generation) === space.generation;
  } }) > 0;
  // Multiple chat panes can share one machine. All observe the latest explicit
  // retry, rather than retaining contradictory component-local errors.
  const results = useMutationState({ filters: { mutationKey, exact: true }, select: mutation => ({ error: mutation.state.error, generation: mutation.state.variables }) });
  const latest = results.at(-1);
  const connectionError = !space.connected && latest?.generation === space.generation ? latest.error : null;
  const busy = pending || activatingSpaceId === space.id || space.status === 'connecting';
  const progress = useRemoteHostConnectionProgress(space.hostId);
  const { copyText } = useClipboard();
  const { data: hosts = [] } = useQuery({
    queryKey: queryKeys.remoteHosts(), queryFn: () => getElectronAPI().listRemoteHosts(),
    enabled: expanded, staleTime: 0,
  });
  const host = hosts.find(candidate => candidate.id === space.hostId);
  const authenticationError = authentication.variables === space.generation ? authentication.error : null;
  const error = authenticationError?.message
    ?? (forceRestart.variables?.generation === space.generation ? forceRestart.error?.message : null)
    ?? connectionError?.message ?? space.error ?? space.failure?.message;
  const authenticationRequired = Boolean(space.failure?.interactiveAuthRequired);
  const failed = Boolean(connectionError) || space.status === 'runtime_failed';
  const state = busy ? 'connecting' : authenticationRequired ? 'authentication' : failed ? 'failed' : 'disconnected';

  const authenticate = async (sequence: number) => {
    if (sequence !== request.current) return;
    const target = await authentication.mutateAsync(space.generation);
    if (sequence !== request.current) return;
    if (target?.failure?.interactiveAuthRequired) setAuthHost(target);
  };
  const reconnect = async (afterAuthentication = false) => {
    if (busy || space.connected) return;
    const sequence = ++request.current;
    if (authenticationRequired && !afterAuthentication) {
      // Authentication is explicit and scoped to this notice; a late result
      // cannot open a dialog after the user leaves the Space/page.
      try { await authenticate(sequence); } catch { /* Retry remains available. */ }
      return;
    }
    try {
      await connection.mutateAsync(space.generation);
    } catch {
      try { await authenticate(sequence); } catch { /* The failed notice owns the error. */ }
    }
  };

  // The live Space projection wins over historical attempts from any control.
  if (space.connected) return null;
  const title = t(busy ? 'space_connection_connecting' : authenticationRequired ? 'space_connection_auth'
    : failed ? 'space_connection_failed' : 'space_connection_offline', { name: space.name });
  const failureCopy = space.failure ? remoteRuntimeFailureCopy(space.failure, notificationCopy.remoteWorkspace) : null;
  const detail = busy
    ? notificationCopy.remoteWorkspace[resolveRemoteWorkspaceConnectionStage(progress?.phase).stage]
    : authenticationRequired ? t('space_connection_auth_hint')
      : space.status === 'runtime_failed' && failureCopy ? failureCopy.message
        : failed ? t('space_connection_failed_hint') : t('space_connection_offline_hint');

  return <>
    <Collapsible open={expanded} onOpenChange={setExpanded}>
      <SpaceConnectionSurface presentation={presentation} suppressed={suppressed || Boolean(authHost)} state={state} title={title} description={detail}
        onDismiss={() => { request.current += 1; setAuthHost(null); }}
        icon={busy ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden /> : <SpaceIcon name={space.icon} strokeWidth={1.5} />}
        actions={<>
          <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>{t('space_connection_notice_details')}<ChevronDown data-icon="inline-end" aria-hidden /></CollapsibleTrigger>
          {!busy && <Button variant="outline" size="sm" onClick={() => void reconnect()}>
            {authenticationRequired ? t('space_connection_authenticate') : failed ? t('space_connection_retry') : t('space_connection_connect')}
          </Button>}
          <ForceRestartSpaceButton space={space} pending={busy} size="sm" onRestart={request => forceRestart.mutateAsync(request)} />
        </>}>
          <CollapsibleContent className="min-w-0">
            <div className="flex min-w-0 flex-col gap-2 pt-2 text-xs text-muted-foreground">
              {space.connection && <p className="break-all font-mono">{space.connection.user}@{space.connection.host}:{space.connection.port}</p>}
              {failureCopy && failureCopy.message !== detail && <p>{failureCopy.message}</p>}
              {error && <p className="whitespace-pre-wrap wrap-break-word">{error}</p>}
              {space.failure?.requestId && <p>{notificationCopy.runtime.requestIdPrefix}: {space.failure.requestId}</p>}
              <div className="flex flex-wrap gap-1">
                <Button variant="ghost" size="sm" onClick={async () => setCopied(await copyText(JSON.stringify({
                  spaceId: space.id, hostId: space.hostId, status: space.status, error, failure: space.failure,
                }, null, 2)))}>
                  {copied ? <Check aria-hidden data-icon="inline-start" /> : <Copy aria-hidden data-icon="inline-start" />}
                  {copied ? notificationCopy.remoteWorkspace.detailsCopied : notificationCopy.remoteWorkspace.copyDetails}
                </Button>
                {host?.logFilePath && <Button variant="ghost" size="sm" onClick={() => openConnectionLogInFilesPane(paneId, { hostId: host.id, path: host.logFilePath! })}>
                  <FileText aria-hidden data-icon="inline-start" />{notificationCopy.remoteWorkspace.openConnectionLog}
                </Button>}
              </div>
            </div>
          </CollapsibleContent>
      </SpaceConnectionSurface>
    </Collapsible>
    <SshHostAuthenticationDialog host={authHost} open={Boolean(authHost)}
      onOpenChange={open => { if (!open) { request.current += 1; setAuthHost(null); } }}
      onConnect={() => reconnect(true)} />
  </>;
}
