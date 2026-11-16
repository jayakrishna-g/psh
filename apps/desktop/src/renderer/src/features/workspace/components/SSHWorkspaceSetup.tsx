import { useState, useEffect, useCallback, useMemo, useRef, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FileTextIcon,
  GlobeIcon,
  LoaderIcon,
  PenLineIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import { RemoteSetupFrame, type RemoteSetupProps } from './RemoteSetupFrame';
import { Input } from '@/ui/input';
import { Label } from '@/ui/label';
import { Skeleton } from '@/ui/skeleton';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/ui/collapsible';
import { Field, FieldGroup, FieldLabel } from '@/ui/form-field';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { ResizablePanelGroup, ResizablePanel, ResizableHandle } from '@/ui/resizable';
import { cn } from '@/lib/utils';
import { queryKeys } from '@/lib/query-keys';
import { messageFromElectronError } from '@/lib/localize-electron-error';
import { getElectronAPI } from '@/lib/rpc';
import { useActiveSpace } from '@/providers/space-provider';
import type { PtyCreateOpts, RemoteWorkspaceWithStatus, SSHHost, SSHPickerSession } from '@/lib/rpc';
import { TreeSurface, type TreeSurfaceItem } from '@/features/files/components/TreeSurface';
import { SshConnectionTerminal } from '@/features/workspace/components/SshConnectionTerminal';
import { RemoteFolderBrowser, type ConnectionState } from '@/routes/_app/workspace/add/-components/remote-folder-browser';
import { AddProjectFinishStep, AddProjectSubmitButton } from '@/routes/_app/workspace/add/-components/finish-step';
import { applyNewWorkspaceAppearance } from '@/features/workspace/lib/new-workspace-appearance';
import { remoteProjectFolders } from '@/features/workspace/lib/remote-project-folders';
import type { WorkspaceAppearance } from '@shared/workspace-appearance';
import { settle } from '@/lib/settle';

// ── SSH tree data model ───────────────────────────────────────────────────────

type SSHTreeNode = TreeSurfaceItem & {
  id: string;
  name: string;
  nodeType: 'config-file' | 'host' | 'manual-group';
  host?: SSHHost;
  configPath?: string;
  childCount?: number;
};

type SSHConfigSource = { path: string; displayPath: string; hosts: SSHHost[] };

function prettifyPath(p: string) {
  return p.replace(/^\/Users\/[^/]+/, '~').replace(/^\/home\/[^/]+/, '~');
}

function makeSource(path: string, hosts: SSHHost[]): SSHConfigSource {
  return { path, displayPath: prettifyPath(path), hosts };
}

function hostEndpoint(h: SSHHost) {
  return `${h.hostname.trim().toLowerCase()}::${(h.user ?? '').trim().toLowerCase()}::${h.port}`;
}

function treeSegment(value: string): string {
  return value.replace(/[\\/]/g, ' - ') || 'item';
}

function buildTree(sources: SSHConfigSource[], manual: SSHHost[], manualLabel: string): SSHTreeNode[] {
  const nodes: SSHTreeNode[] = [];
  for (const source of sources) {
    const sourcePath = `${treeSegment(source.displayPath)}/`;
    nodes.push({
      id: `config:${source.path}`,
      name: source.displayPath,
      path: sourcePath,
      treePath: sourcePath,
      kind: 'directory',
      nodeType: 'config-file',
      configPath: source.path,
      childCount: source.hosts.length,
    });
    for (const h of source.hosts) {
      nodes.push({
        id: `host:${source.path}:${h.name}`,
        name: h.name,
        path: `${sourcePath}${treeSegment(h.name)}`,
        treePath: `${sourcePath}${treeSegment(h.name)}`,
        kind: 'file',
        nodeType: 'host' as const,
        host: h,
        configPath: source.path,
      });
    }
  }
  if (manual.length > 0) {
    nodes.push({
      id: 'manual-group',
      name: manualLabel,
      path: 'Manual/',
      treePath: 'Manual/',
      kind: 'directory',
      nodeType: 'manual-group',
      childCount: manual.length,
    });
    manual.forEach((h, i) => {
      nodes.push({
        id: `manual:${i}:${h.hostname}`,
        name: h.hostname,
        path: `Manual/${treeSegment(h.hostname)}`,
        treePath: `Manual/${treeSegment(h.hostname)}`,
        kind: 'file',
        nodeType: 'host' as const,
        host: h,
      });
    });
  }
  return nodes;
}

// ── Route component ───────────────────────────────────────────────────────────

export function SSHWorkspaceSetup({ intent = 'project', spaceId, spacePreferences, spaceDetails, onSuggestedName, onComplete, onBack, onCancel, onBusyChange, embedded = false }: RemoteSetupProps & { spaceId?: string }) {
  const creatingSpace = intent === 'space';
  const { t } = useTranslation('workspace');
  const { t: te } = useTranslation('errors');
  const queryClient = useQueryClient();
  const { spaces } = useActiveSpace();
  const initializedSpaceId = useRef<string | null>(null);
  const fieldId = useId();
  const [terminalExpanded, setTerminalExpanded] = useState(false);

  const [step, setStep] = useState<1 | 2 | 3>(1);

  // Host picker state
  const [configSources, setConfigSources] = useState<SSHConfigSource[]>([]);
  const [sshLoading, setSshLoading] = useState(true);
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [selectedSSHHost, setSelectedSSHHost] = useState<SSHHost | null>(null);
  const [manualHosts, setManualHosts] = useState<SSHHost[]>([]);
  const [showManualEntry, setShowManualEntry] = useState(false);
  const [manualHost, setManualHost] = useState('');
  const [manualUser, setManualUser] = useState('');

  // Connection state
  const [host, setHost] = useState('');
  const [user, setUser] = useState('');
  const [sshPort, setSshPort] = useState(22);
  const [identityFile, setIdentityFile] = useState<string | undefined>();
  const [configAlias, setConfigAlias] = useState<string | undefined>();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [explorerState, setExplorerState] = useState<ConnectionState>({ status: 'idle' });
  const [pickerSession, setPickerSession] = useState<SSHPickerSession | null>(null);
  const [pickerConnectNonce, setPickerConnectNonce] = useState(0);
  const [authenticatedConnectionKey, setAuthenticatedConnectionKey] = useState<string | null>(null);
  // Confirm state
  const [remotePath, setRemotePath] = useState('');
  const [label, setLabel] = useState('');
  const [appearance, setAppearance] = useState<WorkspaceAppearance>({});
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [emojiInvalid, setEmojiInvalid] = useState(false);
  const saving = useRef(false);
  useEffect(() => { onBusyChange?.(submitting); }, [onBusyChange, submitting]);

  const activePickerSessionIdRef = useRef<string | null>(null);

  // Adding a project to an existing Space retains its SSH identity. Adding a
  // new Space omits spaceId and continues through the normal host chooser.
  useEffect(() => {
    if (!spaceId || initializedSpaceId.current === spaceId) return;
    const space = spaces.find((space) => space.id === spaceId);
    const connection = space?.connection;
    if (!connection) return;
    initializedSpaceId.current = space.id;
    setStep(2);
    setSelectedHostId(space.id);
    setSelectedSSHHost({
      name: connection.configAlias ?? space.name,
      hostname: connection.host,
      user: connection.user,
      port: connection.port,
      identityFile: connection.identityFile ?? null,
    });
    setHost(connection.host);
    setUser(connection.user);
    setSshPort(connection.port);
    setIdentityFile(connection.identityFile);
    setConfigAlias(connection.configAlias);
    setExplorerState({ status: 'connecting' });
  }, [spaceId, spaces]);

  // Load SSH hosts
  useEffect(() => {
    if (spaceId) { setSshLoading(false); return; }
    setSshLoading(true);
    const api = getElectronAPI();
    Promise.all([api?.getDefaultSSHConfigPath?.().catch(() => null), api?.listSSHHosts?.().catch(() => [] as SSHHost[])])
      .then(([path, hosts]) => setConfigSources([makeSource(path ?? '~/.ssh/config', hosts ?? [])]))
      .catch(() => setConfigSources([makeSource('~/.ssh/config', [])]))
      .finally(() => setSshLoading(false));
  }, [spaceId]);

  const knownEndpoints = useMemo(() => new Set([...manualHosts.map(hostEndpoint), ...configSources.flatMap((s) => s.hosts.map(hostEndpoint))]), [configSources, manualHosts]);
  const manualHostExists = useMemo(() => {
    const h = manualHost.trim(), u = manualUser.trim();
    if (!h || !u) return false;
    return knownEndpoints.has(`${h.toLowerCase()}::${u.toLowerCase()}::22`);
  }, [knownEndpoints, manualHost, manualUser]);

  const steps = useMemo(() => creatingSpace
    ? [t('step_host'), t('sidebar:space_connection_type')]
    : [t('step_host'), t('step_folder'), t('step_label')], [creatingSpace, t]);
  const treeData = useMemo(() => buildTree(configSources, manualHosts, t('manual')), [configSources, manualHosts, t]);

  const handleImportConfig = useCallback(async () => {
    const picked = await getElectronAPI()?.selectSSHConfigFile?.();
    if (!picked || configSources.some((s) => s.path === picked)) return;
    const hosts = await getElectronAPI()?.listSSHHosts?.(picked) ?? [];
    setConfigSources((prev) => [...prev, makeSource(picked, hosts)]);
  }, [configSources]);

  const selectHost = useCallback((nodeData: SSHTreeNode) => {
    if (saving.current || spaceId) return;
    const h = nodeData.host;
    if (!h) return;
    onSuggestedName?.(h.name.slice(0, 64));
    setError(null);
    setTerminalExpanded(false);
    setStep(2);
    setSelectedHostId(nodeData.id);
    setSelectedSSHHost(h);
    setHost(h.hostname);
    setUser(h.user ?? '');
    setSshPort(h.port);
    setRemotePath('');
    setLabel('');
    setIdentityFile(h.identityFile ?? undefined);
    setConfigAlias(nodeData.configPath ? h.name : undefined);
    setPickerConnectNonce(0);
    setAuthenticatedConnectionKey(null);
    setExplorerState({ status: 'connecting' });
  }, [onSuggestedName, spaceId]);

  const handleAddManualHost = useCallback(() => {
    if (!manualHost.trim() || !manualUser.trim() || manualHostExists) return;
    const host: SSHHost = { name: manualHost.trim(), hostname: manualHost.trim(), user: manualUser.trim(), port: 22, identityFile: null };
    setManualHosts(prev => [...prev, host]);
    if (creatingSpace) selectHost({ id: `manual:${manualHosts.length}:${host.hostname}`, name: host.name, path: host.name, kind: 'file', nodeType: 'host', host });
    setManualHost('');
    setManualUser('');
    setShowManualEntry(false);
  }, [creatingSpace, manualHost, manualUser, manualHostExists, manualHosts.length, selectHost]);

  const resetHostSelection = useCallback(() => {
    setStep(1);
    setSelectedHostId(null);
    setSelectedSSHHost(null);
    setHost('');
    setUser('');
    setSshPort(22);
    setIdentityFile(undefined);
    setConfigAlias(undefined);
    setAdvancedOpen(false);
    setExplorerState({ status: 'idle' });
    setPickerSession(null);
    setAuthenticatedConnectionKey(null);
    setRemotePath('');
    setLabel('');
    setError(null);
    setSubmitting(false);
  }, []);

  const disposeSession = useCallback(async (id: string) => {
    try { await getElectronAPI().sshPickerDispose(id); } catch { /* ignore */ }
  }, []);

  const resolvedHost = host.trim() || selectedSSHHost?.hostname || '';
  const resolvedUser = user.trim() || selectedSSHHost?.user || '';
  const resolvedPort = sshPort || selectedSSHHost?.port || 22;

  // Where this machine's projects already live, offered as places to browse.
  const { data: remoteProjects = [] } = useQuery<RemoteWorkspaceWithStatus[]>({
    queryKey: queryKeys.remoteWorkspaces(),
    queryFn: () => getElectronAPI().listRemoteWorkspaces(),
    enabled: !creatingSpace,
    staleTime: 60_000,
  });
  const projectFolders = useMemo(
    () => remoteProjectFolders(remoteProjects, { host: resolvedHost, user: resolvedUser, port: resolvedPort }),
    [remoteProjects, resolvedHost, resolvedUser, resolvedPort],
  );

  const pickerShouldBeActive = selectedSSHHost !== null && !!resolvedHost && (!!resolvedUser || !!configAlias);
  const connectionAttemptKey = useMemo(() => [
    configAlias ?? '',
    resolvedUser,
    resolvedHost,
    resolvedPort,
    identityFile ?? '',
    pickerConnectNonce,
  ].join('::'), [configAlias, resolvedUser, resolvedHost, resolvedPort, identityFile, pickerConnectNonce]);
  const authenticationReady = authenticatedConnectionKey === connectionAttemptKey;
  const terminalTarget = useMemo<Extract<PtyCreateOpts, { type: 'ssh' }>>(() => ({
    type: 'ssh',
    host: resolvedHost,
    user: resolvedUser || undefined,
    port: resolvedPort,
    identityFile,
    configAlias,
  }), [configAlias, identityFile, resolvedHost, resolvedPort, resolvedUser]);

  // Picker commands reuse the host process authenticated by the terminal view.
  useEffect(() => {
    let cancelled = false;
    if (creatingSpace || !pickerShouldBeActive || !authenticationReady) {
      const prev = activePickerSessionIdRef.current;
      activePickerSessionIdRef.current = null;
      setPickerSession(null);
      if (prev) void disposeSession(prev);
      return;
    }

    const prev = activePickerSessionIdRef.current;
    activePickerSessionIdRef.current = null;
    setPickerSession(null);
    setExplorerState({ status: 'connecting' });

    void (async () => {
      if (prev) await disposeSession(prev);
      try {
        const session = await getElectronAPI().sshPickerConnect({
          host: resolvedHost,
          user: resolvedUser,
          port: resolvedPort,
          identityFile,
          configAlias,
        });
        if (cancelled) { await disposeSession(session.sessionId); return; }
        activePickerSessionIdRef.current = session.sessionId;
        setPickerSession(session);
      } catch (err) {
        if (cancelled) return;
        setExplorerState({
          status: 'error',
          error: messageFromElectronError(err, te('failed_connect'), te),
        });
      }
    })();

    return () => {
      cancelled = true;
      const id = activePickerSessionIdRef.current;
      if (id) { activePickerSessionIdRef.current = null; setPickerSession((s) => (s?.sessionId === id ? null : s)); void disposeSession(id); }
    };
  }, [
    creatingSpace,
    pickerShouldBeActive,
    authenticationReady,
    pickerConnectNonce,
    resolvedHost,
    resolvedUser,
    resolvedPort,
    identityFile,
    configAlias,
    disposeSession,
    te,
  ]);

  const handleConfirm = async () => {
    const selectedRemoteRoot = remotePath.trim();
    if (saving.current || !resolvedHost) return;
    if (creatingSpace ? !spacePreferences?.name.trim() || !authenticationReady || explorerState.status === 'error' : !selectedRemoteRoot) return;
    saving.current = true;
    setError(null);
    setSubmitting(true);
    const settled = await settle(async () => {
      const connection = { host: resolvedHost, user: resolvedUser, port: resolvedPort, identityFile, configAlias };
      const saved = creatingSpace
        ? await getElectronAPI().createSshSpace({ ...connection, preferences: spacePreferences! })
        : await getElectronAPI().addRemoteWorkspace({
        label: label || selectedRemoteRoot.split('/').filter(Boolean).pop() || resolvedHost,
        host: resolvedHost,
        user: resolvedUser,
        port: resolvedPort,
        remoteRoot: selectedRemoteRoot,
        identityFile,
        configAlias,
      });
      if (!creatingSpace) await applyNewWorkspaceAppearance('remote', saved.id, appearance);
      const sessionId = pickerSession?.sessionId ?? activePickerSessionIdRef.current;
      if (sessionId) {
        activePickerSessionIdRef.current = null;
        setPickerSession((session) => (session?.sessionId === sessionId ? null : session));
        void disposeSession(sessionId);
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.spaces() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() }),
      ]);
      await onComplete(saved.id);
    });
    if (!settled.ok) {
      const err = settled.error;
      setError(messageFromElectronError(err, creatingSpace ? t('sidebar:space_create_failed') : te('failed_create_workspace'), te));
    }
    saving.current = false;
    setSubmitting(false);
  };

  const derivedLabel = label || remotePath.split('/').filter(Boolean).pop() || resolvedHost;
  const machineAuthenticated = creatingSpace && authenticationReady && explorerState.status !== 'error';
  const explorerStatusLabel = machineAuthenticated || explorerState.status === 'connected'
    ? t('connected')
    : explorerState.status === 'error'
      ? t('browse_failed')
      : explorerState.status === 'connecting'
        ? t('connecting')
        : t('ready');
  const connectionTerminalState = pickerSession || machineAuthenticated
    ? 'connected'
    : explorerState.status === 'error'
      ? 'error'
      : authenticationReady
        ? 'authenticated'
        : 'connecting';
  const connectionTerminalStatus = connectionTerminalState === 'connected'
    ? t('connected')
    : connectionTerminalState === 'error'
      ? t('connection_failed')
      : connectionTerminalState === 'authenticated'
        ? t('ssh_authenticated')
        : t('ssh_authenticating');
  const retryConnection = () => {
    setExplorerState({ status: 'connecting' });
    setAuthenticatedConnectionKey(null);
    setPickerConnectNonce((value) => value + 1);
  };
  const connectionTerminal = (
    <SshConnectionTerminal
      key={connectionAttemptKey}
      target={terminalTarget}
      state={connectionTerminalState}
      statusLabel={connectionTerminalStatus}
      connectingMessage={t('ssh_terminal_connecting', { host: terminalTarget.configAlias || resolvedHost })}
      authenticatedMessage={creatingSpace ? t('ssh_terminal_ready') : t('ssh_terminal_authenticated')}
      connectedMessage={t('ssh_terminal_ready')}
      exitedMessage={(code) => t('ssh_terminal_exited', { code })}
      retryLabel={t('retry')}
      onAuthenticated={() => setAuthenticatedConnectionKey(connectionAttemptKey)}
      onExit={(code) => {
        setExplorerState({
          status: 'error',
          error: t('ssh_terminal_exited', { code }),
        });
      }}
      onRetry={retryConnection}
    />
  );
  const remoteFolderPanel = pickerSession?.sessionId ? (
    <RemoteFolderBrowser
      key={pickerSession.sessionId}
      sessionId={pickerSession.sessionId}
      initialPath={remotePath || '~'}
      places={projectFolders}
      onStateChange={setExplorerState}
      onSelect={(path) => {
        const previousDefault = remotePath.split('/').filter(Boolean).pop() || resolvedHost;
        const selectedFolderName = path.split('/').filter(Boolean).pop() || resolvedHost;
        setLabel((currentLabel) => (
          currentLabel && currentLabel !== previousDefault
            ? currentLabel
            : selectedFolderName
        ));
        setRemotePath(path);
        setStep(3);
      }}
    />
  ) : null;

  return (
    <RemoteSetupFrame embedded={embedded} compact={creatingSpace} details={spaceDetails} step={step} steps={steps} busy={submitting} onCancel={onCancel}
      action={creatingSpace ? <Button onClick={handleConfirm} disabled={submitting || !machineAuthenticated || !spacePreferences?.name.trim()}>{submitting ? t('adding') : t('sidebar:space_create_connect')}</Button>
        : embedded && step === 3 ? <AddProjectSubmitButton submitting={submitting} disabled={submitting || !remotePath.trim() || emojiInvalid} onClick={() => void handleConfirm()} />
        : undefined}
        title={creatingSpace ? t('sidebar:space_remote_ssh') : t('add_ssh_workspace')}
        onBack={() => {
          if (step === 3) {
            setStep(2);
            return;
          }
          if (step === 2) {
            if (spaceId) { onBack(); return; }
            resetHostSelection();
            return;
          }
          onBack();
        }}
      >

      {creatingSpace && <div className="flex shrink-0 flex-col gap-3 px-5">
        <FieldGroup className="gap-3">
          <Field>
            <FieldLabel htmlFor={`${fieldId}-host`}>{t('sidebar:space_machine')}</FieldLabel>
            <Select value={selectedHostId ?? ''} disabled={submitting || sshLoading} onValueChange={id => {
              const node = treeData.find(node => node.id === id); if (node) selectHost(node);
            }}>
              <SelectTrigger id={`${fieldId}-host`} aria-label={t('sidebar:space_machine')}><SelectValue placeholder={t('choose_ssh_host')} /></SelectTrigger>
              <SelectContent><SelectGroup>
                {treeData.filter(node => node.nodeType === 'host').map(node => <SelectItem key={node.id} value={node.id}>{node.name}</SelectItem>)}
              </SelectGroup></SelectContent>
            </Select>
          </Field>
        </FieldGroup>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" disabled={submitting} onClick={() => setShowManualEntry(value => !value)}><PlusIcon size="1em" data-icon="inline-start" />{t('add_host_manually')}</Button>
          <Button variant="ghost" size="sm" disabled={submitting} onClick={handleImportConfig}><FileTextIcon size="1em" data-icon="inline-start" />{t('import_ssh_config')}</Button>
          {selectedSSHHost && <Button variant="ghost" size="sm" disabled={submitting} aria-expanded={advancedOpen} onClick={() => setAdvancedOpen(value => !value)}>{t('advanced')}</Button>}
        </div>
        {!sshLoading && !treeData.some(node => node.nodeType === 'host') && <p className="text-sm text-muted-foreground">{t('no_ssh_hosts')}</p>}
        {showManualEntry && <FieldGroup className="gap-3">
          <Field><FieldLabel htmlFor={`${fieldId}-hostname`}>{t('hostname_or_ip')}</FieldLabel><Input id={`${fieldId}-hostname`} disabled={submitting} value={manualHost} onChange={event => setManualHost(event.target.value)} /></Field>
          <Field><FieldLabel htmlFor={`${fieldId}-user`}>{t('user')}</FieldLabel><Input id={`${fieldId}-user`} disabled={submitting} value={manualUser} onChange={event => setManualUser(event.target.value)} /></Field>
          {manualHostExists && <p className="text-sm text-muted-foreground">{t('host_already_exists')}</p>}
          <Button variant="outline" disabled={submitting || !manualHost.trim() || !manualUser.trim() || manualHostExists} onClick={handleAddManualHost}>{t('add')}</Button>
        </FieldGroup>}
        {advancedOpen && <FieldGroup><Field><FieldLabel htmlFor={`${fieldId}-port`}>{t('ssh_port')}</FieldLabel>
          <Input id={`${fieldId}-port`} type="number" min={1} max={65535} value={sshPort} disabled={submitting} onChange={event => {
            setSshPort(Number.parseInt(event.target.value, 10) || 22); setAuthenticatedConnectionKey(null); setPickerConnectNonce(value => value + 1);
          }} />
        </Field></FieldGroup>}
        {selectedSSHHost && <Collapsible open={!machineAuthenticated || terminalExpanded} onOpenChange={setTerminalExpanded}>
          <CollapsibleTrigger render={<Button variant="ghost" size="sm" aria-label={t('sidebar:space_connection_details')} />}>
            <ChevronDownIcon size="1em" data-icon="inline-start" />{machineAuthenticated ? t('ssh_authenticated') : connectionTerminalStatus}
          </CollapsibleTrigger>
          <CollapsibleContent keepMounted className="data-closed:hidden"><div className="h-44 overflow-hidden rounded-md border">{connectionTerminal}</div></CollapsibleContent>
        </Collapsible>}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      </div>}

      {/* Project setup retains the full host/browser surface. */}
      {!creatingSpace && step <= 2 && (
        <ResizablePanelGroup key={step} direction="horizontal" className="flex-1 min-h-0">
          {!spaceId && <ResizablePanel
            defaultSize="30%"
            minSize="240px"
            maxSize="40%"
            className="flex flex-col overflow-hidden"
          >
            <div className="flex items-center justify-between px-3 py-2 border-b border-border/40 shrink-0">
              <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('ssh_hosts')}</span>
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button variant="ghost" size="icon" className="h-5 w-5" />}><PlusIcon className="h-3 w-3" /></DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-44">
                  <DropdownMenuItem onClick={handleImportConfig}><FileTextIcon className="h-3.5 w-3.5 mr-2" />{t('import_ssh_config')}</DropdownMenuItem>
                  <DropdownMenuItem onClick={() => setShowManualEntry(true)}><PenLineIcon className="h-3.5 w-3.5 mr-2" />{t('add_host_manually')}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            <div className="min-h-0 flex-1 overflow-hidden">
              {sshLoading ? (
                <div className="p-3 space-y-1.5">
                  {[1,2,3].map(i => <Skeleton key={i} className="h-6 w-full rounded" />)}
                </div>
              ) : (
                <TreeSurface
                  items={treeData}
                  initialExpansion="open"
                  emptyLabel={t('no_ssh_hosts')}
                  onSelect={(item) => {
                    if (item.nodeType === 'host') selectHost(item);
                  }}
                  renderRowDecoration={(item) => {
                    if (item.id === selectedHostId) return { text: t('selected_abbr'), title: t('selected') };
                    if (item.nodeType !== 'host') return { text: String(item.childCount ?? 0), title: t('hosts') };
                    if (item.host?.port && item.host.port !== 22) return { text: String(item.host.port), title: t('ssh_port') };
                    return null;
                  }}
                />
              )}
            </div>

            {showManualEntry && (
              <div className="px-2 py-2 border-t border-border/40 shrink-0 space-y-1.5">
                <Input placeholder={t('hostname_or_ip')} value={manualHost} onChange={(e) => setManualHost(e.target.value)} className="h-7 text-xs" autoFocus />
                <Input placeholder={t('user')} value={manualUser} onChange={(e) => setManualUser(e.target.value)} className="h-7 text-xs" />
                {manualHostExists && <p className="text-xs text-muted-foreground">{t('host_already_exists')}</p>}
                <div className="flex gap-1">
                  <Button size="sm" className="flex-1 h-6 text-xs" disabled={!manualHost.trim() || !manualUser.trim() || manualHostExists} onClick={handleAddManualHost}>{t('add')}</Button>
                  <Button variant="ghost" size="sm" className="h-6 text-xs" onClick={() => setShowManualEntry(false)}>{t('cancel')}</Button>
                </div>
              </div>
            )}
          </ResizablePanel>}

          {!spaceId && <ResizableHandle />}

          {/* Right: terminal while connecting, then the remote folder explorer. */}
          <ResizablePanel defaultSize={spaceId ? '100%' : '70%'} minSize="360px" className="flex flex-col overflow-hidden">
            {!selectedSSHHost ? (
              <div className="flex h-full items-center justify-center px-6 py-10">
                <div className="max-w-sm rounded-lg border border-dashed border-border bg-muted/20 p-6 text-center">
                  <ServerIcon className="mx-auto h-8 w-8 text-muted-foreground/70" />
                  <h3 className="mt-4 text-sm font-medium">{t('choose_ssh_host')}</h3>
                  <p className="mt-2 text-sm text-muted-foreground">{creatingSpace ? t('sidebar:space_machine_only') : t('choose_ssh_host_desc')}</p>
                </div>
              </div>
            ) : (
              <>
                <div className="flex shrink-0 items-center gap-2 border-b border-border/40 px-3 py-1.5">
                  <GlobeIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 truncate text-xs font-medium">
                    {resolvedUser ? `${resolvedUser}@` : ''}{configAlias || resolvedHost}
                  </span>
                  <span className={cn(
                    'inline-flex shrink-0 items-center gap-1.5 text-xs',
                    (machineAuthenticated || explorerState.status === 'connected') && 'text-success',
                    explorerState.status === 'error' && 'text-destructive',
                    !machineAuthenticated && (explorerState.status === 'idle' || explorerState.status === 'connecting') && 'text-muted-foreground',
                  )}>
                    {explorerState.status === 'connecting' && !machineAuthenticated ? (
                      <LoaderIcon className="h-3 w-3 animate-spin" />
                    ) : (
                      <span className={cn(
                        'h-1.5 w-1.5 rounded-full bg-muted-foreground/60',
                        (machineAuthenticated || explorerState.status === 'connected') && 'bg-success',
                        explorerState.status === 'error' && 'bg-destructive',
                      )} />
                    )}
                    {explorerStatusLabel}
                  </span>
                  {explorerState.status === 'error' && (
                    <Button variant="ghost" size="icon" className="h-6 w-6" title={t('retry')} onClick={retryConnection}>
                      <RefreshCwIcon className="h-3.5 w-3.5" />
                    </Button>
                  )}
                  {!spaceId && <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen} className="ml-auto">
                    <CollapsibleTrigger render={<Button variant="ghost" size="sm" className="h-6 gap-1 px-2 text-xs text-muted-foreground" />}>
                      {advancedOpen ? <ChevronDownIcon className="h-3 w-3" /> : <ChevronRightIcon className="h-3 w-3" />}
                      {t('advanced')}
                    </CollapsibleTrigger>
                  </Collapsible>}
                </div>

                {advancedOpen && (
                  <div className="flex shrink-0 items-center gap-3 border-b border-border/40 bg-muted/20 px-3 py-2">
                    <Label htmlFor="ssh-port" className="text-xs text-muted-foreground">{t('ssh_port')}</Label>
                    <Input
                      id="ssh-port"
                      type="number"
                      min={1}
                      max={65535}
                      value={sshPort}
                      disabled={submitting}
                      onChange={(event) => {
                        setSshPort(Number.parseInt(event.target.value, 10) || 22);
                        setAuthenticatedConnectionKey(null);
                        setPickerConnectNonce((value) => value + 1);
                      }}
                      className="h-7 w-24 text-xs"
                    />
                  </div>
                )}

                <div className="min-h-0 flex-1">
                  {!creatingSpace && pickerSession?.sessionId
                    ? remoteFolderPanel
                    : connectionTerminal}
                </div>
              </>
            )}
          </ResizablePanel>
        </ResizablePanelGroup>
      )}

      {/* Step 3: Confirm */}
      {step === 3 && (
        <div className="flex-1 overflow-y-auto px-6">
          <AddProjectFinishStep
            inputId="ws-label"
            location={<>{resolvedUser ? `${resolvedUser}@` : ''}{resolvedHost}:{remotePath}</>}
            locationIcon={GlobeIcon}
            label={label}
            labelPlaceholder={derivedLabel}
            onLabelChange={setLabel}
            appearance={appearance}
            onAppearanceChange={setAppearance}
            error={error}
            submitting={submitting}
            canSubmit={Boolean(remotePath.trim())}
            onConfirm={() => void handleConfirm()}
            hideSubmit={embedded}
            onEmojiInvalidChange={setEmojiInvalid}
          />
        </div>
      )}
    </RemoteSetupFrame>
  );
}
