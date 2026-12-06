/**
 * DeveloperPage — runtime debugging and diagnostic view.
 *
 * Shows lifecycle phase, workspace sessions, chat states, connections,
 * MCP servers, and IPC message log. Auto-refreshes every 3 seconds.
 */

import React, { useRef, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  CopyIcon,
  EyeIcon,
  MapIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
} from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/ui/tabs';
import { Card } from '@/ui/card';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import { ScrollArea } from '@/ui/scroll-area';
import { Separator } from '@/ui/separator';
import { PageHeader } from '@/ui/page-header';
import { getElectronAPI } from '@/lib/rpc';
import type { DebugInfo, RuntimeHealthResponse, TunnelInfo, AppLifecyclePhase, IpcLogEntry, RuntimeLogEntry } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import { postMessage, useAppLifecyclePhase } from '@/providers/host-state-provider';
import { cn } from '@/lib/utils';
import { FEATURE_TOURS } from '@/features/onboarding/lib/tours';
import {
  localizeOnboardingMessage,
  onboardingItemLabel,
  onboardingStepLabel,
} from '@/features/onboarding/lib/localize-onboarding';
import type { AppIssue } from '@shared/app-issues';
import { dismissIssue, useIssues } from '@/features/issues/issue-store';
import { settle } from '@/lib/settle';

type DeveloperPageProps = {
  onBack: () => void;
  onPreviewOnboarding: () => void;
  onOpenOnboarding: () => void;
};

const REFETCH_INTERVAL = 3000;

const phaseColors: Record<AppLifecyclePhase, string> = {
  uninitialized: 'bg-muted-foreground',
  runtime_installing: 'bg-warning',
  runtime_starting: 'bg-warning',
  runtime_ready: 'bg-info',
  authenticated: 'bg-success',
  runtime_error: 'bg-destructive',
};

const tunnelStateColors: Record<string, string> = {
  connecting: 'bg-warning',
  connected: 'bg-success',
  disconnected: 'bg-muted-foreground',
  error: 'bg-destructive',
};

const issueSeverityClasses: Record<AppIssue['severity'], string> = {
  info: 'bg-info',
  warning: 'bg-warning',
  error: 'bg-destructive',
  critical: 'bg-destructive',
};

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
  return `${Math.floor(ms / 3_600_000)}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function formatTimestamp(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
    + '.' + String(d.getMilliseconds()).padStart(3, '0');
}

function formatIssueTimestamp(value: string): string {
  const ts = Date.parse(value);
  if (!Number.isFinite(ts)) return value;
  return formatTimestamp(ts);
}

export function DeveloperPage({ onBack, onPreviewOnboarding, onOpenOnboarding }: DeveloperPageProps) {
  const { t } = useTranslation('developer');
  const { t: to } = useTranslation('onboarding');
  const lifecyclePhase = useAppLifecyclePhase();
  const issues = useIssues();

  const { data: debugInfo, refetch: refetchDebug } = useQuery<DebugInfo>({
    queryKey: queryKeys.debugInfo(),
    queryFn: () => getElectronAPI().getDebugInfo(),
    refetchInterval: REFETCH_INTERVAL,
  });

  const { data: health } = useQuery<RuntimeHealthResponse | null>({
    queryKey: queryKeys.runtimeHealth(),
    queryFn: () => getElectronAPI().getRuntimeHealth(),
    refetchInterval: REFETCH_INTERVAL,
  });

  const { data: tunnels = [] } = useQuery<TunnelInfo[]>({
    queryKey: queryKeys.sshTunnels(),
    queryFn: () => getElectronAPI().getSshTunnelInfo(),
    refetchInterval: REFETCH_INTERVAL,
  });

  const { data: onboarding, refetch: refetchOnboarding } = useQuery({
    queryKey: ['developer', 'onboarding-session'],
    queryFn: () => getElectronAPI().getOnboardingSession(),
    refetchInterval: REFETCH_INTERVAL,
  });

  const handleResetOnboarding = async () => {
    await getElectronAPI().resetOnboarding();
    await refetchOnboarding();
    onOpenOnboarding();
  };

  const handleCompleteOnboarding = async () => {
    await getElectronAPI().completeOnboarding({ force: true });
    await refetchOnboarding();
  };

  const handleResetTours = async () => {
    await getElectronAPI().resetTours();
    await refetchOnboarding();
  };

  return (
    <div className="flex flex-col h-full">
      <PageHeader
        title={t('title')}
        action={
          <Button variant="ghost" size="sm" className="h-7 gap-1.5 text-xs shrink-0" onClick={() => refetchDebug()}>
            <RefreshCwIcon className="h-3.5 w-3.5" />
            {t('refresh')}
          </Button>
        }
      />
      {/* Tabs */}
      <Tabs defaultValue="runtime" className="flex-1 flex flex-col min-h-0 px-6 pt-3">
        <TabsList className="h-auto w-full shrink-0 flex-wrap justify-start gap-1">
          <TabsTrigger value="runtime" className="text-xs">{t('tab_runtime')}</TabsTrigger>
          <TabsTrigger value="workspaces" className="text-xs">{t('tab_workspaces')}</TabsTrigger>
          <TabsTrigger value="chats" className="text-xs">{t('tab_chats')}</TabsTrigger>
          <TabsTrigger value="connections" className="text-xs">{t('tab_connections')}</TabsTrigger>
          <TabsTrigger value="mcp" className="text-xs">{t('tab_mcp_servers')}</TabsTrigger>
          <TabsTrigger value="issues" className="gap-1.5 text-xs">
            {t('tab_issues')}
            {issues.length > 0 && (
              <Badge variant="secondary" className="h-4 px-1.5 py-0 text-xs">
                {issues.length}
              </Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="onboarding" className="text-xs">{t('tab_onboarding')}</TabsTrigger>
          <TabsTrigger value="ipc" className="text-xs">{t('tab_ipc_log')}</TabsTrigger>
          <TabsTrigger value="logs" className="text-xs">{t('tab_logs')}</TabsTrigger>
          <TabsTrigger value="diagnostics" className="text-xs">{t('tab_diagnostics')}</TabsTrigger>
        </TabsList>

        <ScrollArea className="flex-1 mt-3">
          {/* ── Runtime Tab ── */}
          <TabsContent value="runtime" className="mt-0 space-y-3">
            <Card className="p-4 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs text-muted-foreground">{t('lifecycle_phase')}</span>
                <Badge variant="outline" className="gap-1.5 text-xs">
                  <span className={cn('h-2 w-2 rounded-full', phaseColors[lifecyclePhase])} />
                  {lifecyclePhase}
                </Badge>
              </div>
              <Separator />
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <span className="text-muted-foreground">{t('runtime_status')}</span>
                  <p className="font-mono mt-0.5">{debugInfo?.runtime.runtimeStatus ?? '-'}</p>
                </div>
                <div>
                  <span className="text-muted-foreground">{t('runtime_url')}</span>
                  <p className="font-mono mt-0.5 break-all">{debugInfo?.runtime.runtimeUrl ?? '-'}</p>
                </div>
                {health && (
                  <>
                    <div>
                      <span className="text-muted-foreground">{t('pid')}</span>
                      <p className="font-mono mt-0.5">{health.pid}</p>
                    </div>
                    <div>
                      <span className="text-muted-foreground">{t('version')}</span>
                      <p className="font-mono mt-0.5">{health.version}</p>
                    </div>
                    <div>
                      <span className="text-muted-foreground">{t('uptime')}</span>
                      <p className="font-mono mt-0.5">{formatUptime(health.uptime)}</p>
                    </div>
                    <div>
                      <span className="text-muted-foreground">{t('api_version')}</span>
                      <p className="font-mono mt-0.5">{health.api_version}</p>
                    </div>
                    <div>
                      <span className="text-muted-foreground">{t('scope_user')}</span>
                      <p className="font-mono mt-0.5">{health.scope_user_id ?? t('shared')}</p>
                    </div>
                    <div>
                      <span className="text-muted-foreground">{t('features')}</span>
                      <p className="font-mono mt-0.5">{health.features ? Object.entries(health.features).filter(([, v]) => v).map(([k]) => k).join(', ') || t('none') : t('none')}</p>
                    </div>
                  </>
                )}
              </div>
              {debugInfo?.runtime.runtimeError && (
                <>
                  <Separator />
                  <div className="text-xs">
                    <span className="text-destructive font-medium">{t('error')}</span>
                    <p className="font-mono mt-1 text-destructive/80 break-all">{debugInfo.runtime.runtimeError}</p>
                  </div>
                </>
              )}
              <Separator />
              <div className="flex items-center gap-3 text-xs">
                <span className="text-muted-foreground">{t('user')}</span>
                <span className="font-mono">{debugInfo?.user ? `${debugInfo.user.username} (${debugInfo.user.id})` : t('not_authenticated')}</span>
              </div>
              <div className="flex justify-end">
                <Button variant="outline" size="sm" className="text-xs h-7" onClick={() => postMessage({ type: 'restartRuntime' })}>
                  {t('restart_runtime')}
                </Button>
              </div>
            </Card>
          </TabsContent>

          {/* ── Workspaces Tab ── */}
          <TabsContent value="workspaces" className="mt-0">
            <Card className="p-0 overflow-hidden">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border/40 text-muted-foreground">
                    <th className="text-left p-2 font-medium">{t('label')}</th>
                    <th className="text-left p-2 font-medium">{t('kind')}</th>
                    <th className="text-left p-2 font-medium">{t('runtime_url')}</th>
                    <th className="text-center p-2 font-medium">{t('connected')}</th>
                    <th className="text-left p-2 font-medium">{t('path')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(debugInfo?.workspaceSessions ?? []).map((ws) => (
                    <tr
                      key={ws.workspaceId}
                      className={cn(
                        'border-b border-border/40',
                        ws.workspaceId === debugInfo?.runtime.runtimeUrl ? 'bg-selected' : '',
                      )}
                    >
                      <td className="p-2 font-medium">{ws.label}</td>
                      <td className="p-2">
                        <Badge variant="outline" className="text-xs">{ws.kind}</Badge>
                      </td>
                      <td className="p-2 font-mono break-all">{ws.runtimeUrl}</td>
                      <td className="p-2 text-center">
                        <span className={cn('inline-block h-2 w-2 rounded-full', ws.connected ? 'bg-success' : 'bg-destructive')} />
                      </td>
                      <td className="p-2 font-mono text-muted-foreground truncate max-w-[200px]">{ws.workspacePath}</td>
                    </tr>
                  ))}
                  {(debugInfo?.workspaceSessions ?? []).length === 0 && (
                    <tr>
                      <td colSpan={5} className="p-4 text-center text-muted-foreground">{t('no_workspace_sessions')}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </Card>
          </TabsContent>

          {/* ── Chats Tab ── */}
          <TabsContent value="chats" className="mt-0">
            <Card className="p-0 overflow-hidden">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border/40 text-muted-foreground">
                    <th className="text-left p-2 font-medium">{t('chat_id')}</th>
                    <th className="text-left p-2 font-medium">{t('workspace')}</th>
                    <th className="text-right p-2 font-medium">{t('messages')}</th>
                    <th className="text-right p-2 font-medium">{t('lines')}</th>
                    <th className="text-center p-2 font-medium">{t('streaming')}</th>
                    <th className="text-right p-2 font-medium">{t('idle')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(debugInfo?.chatStates ?? []).map((cs) => {
                    const ttlMinutes = 30;
                    const idleMinutes = cs.idleMs / 60_000;
                    const nearEviction = idleMinutes > ttlMinutes * 0.8;
                    return (
                      <tr key={cs.key} className={cn('border-b border-border/40', nearEviction && 'bg-warning/10')}>
                        <td className="p-2 font-mono">{cs.chatId.slice(0, 8)}...</td>
                        <td className="p-2 font-mono">{cs.workspaceId.slice(0, 8)}...</td>
                        <td className="p-2 text-right">{cs.messageCount}</td>
                        <td className="p-2 text-right">{cs.lineCount}</td>
                        <td className="p-2 text-center">
                          {cs.isStreaming ? (
                            <Badge variant="default" className="bg-info text-xs">{t('streaming')}</Badge>
                          ) : (
                            <span className="text-muted-foreground">-</span>
                          )}
                        </td>
                        <td className={cn('p-2 text-right font-mono', nearEviction && 'text-warning')}>
                          {formatMs(cs.idleMs)}
                        </td>
                      </tr>
                    );
                  })}
                  {(debugInfo?.chatStates ?? []).length === 0 && (
                    <tr>
                      <td colSpan={6} className="p-4 text-center text-muted-foreground">{t('no_cached_chat_states')}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </Card>
          </TabsContent>

          {/* ── Connections Tab ── */}
          <TabsContent value="connections" className="mt-0 space-y-3">
            <div>
              <h3 className="text-xs font-medium text-muted-foreground mb-2">{t('socket_connections')}</h3>
              <Card className="p-0 overflow-hidden">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border/40 text-muted-foreground">
                      <th className="text-left p-2 font-medium">{t('runtime_url')}</th>
                      <th className="text-center p-2 font-medium">{t('connected')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(debugInfo?.stream?.socketConnections ?? []).map((sc, i) => (
                      <tr key={i} className="border-b border-border/40">
                        <td className="p-2 font-mono">{sc.runtimeUrl}</td>
                        <td className="p-2 text-center">
                          <span className={cn('inline-block h-2 w-2 rounded-full', sc.connected ? 'bg-success' : 'bg-destructive')} />
                        </td>
                      </tr>
                    ))}
                    {(debugInfo?.stream?.socketConnections ?? []).length === 0 && (
                      <tr>
                        <td colSpan={2} className="p-4 text-center text-muted-foreground">{t('no_socket_connections')}</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </Card>
            </div>

            <div>
              <h3 className="text-xs font-medium text-muted-foreground mb-2">{t('ssh_tunnels')}</h3>
              <Card className="p-0 overflow-hidden">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-border/40 text-muted-foreground">
                      <th className="text-left p-2 font-medium">{t('id')}</th>
                      <th className="text-center p-2 font-medium">{t('state')}</th>
                      <th className="text-left p-2 font-medium">{t('local_port')}</th>
                      <th className="text-left p-2 font-medium">{t('remote')}</th>
                      <th className="text-left p-2 font-medium">{t('error')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tunnels.map((t) => (
                      <tr key={t.id} className="border-b border-border/40">
                        <td className="p-2 font-mono">{t.id.slice(0, 8)}...</td>
                        <td className="p-2 text-center">
                          <Badge variant="outline" className="gap-1 text-xs">
                            <span className={cn('h-1.5 w-1.5 rounded-full', tunnelStateColors[t.state] ?? 'bg-muted-foreground')} />
                            {t.state}
                          </Badge>
                        </td>
                        <td className="p-2 font-mono">{t.localPort}</td>
                        <td className="p-2 font-mono">{t.user}@{t.host}:{t.sshPort} :{t.remotePort}</td>
                        <td className="p-2 text-destructive/80 truncate max-w-[200px]">{t.error ?? '-'}</td>
                      </tr>
                    ))}
                    {tunnels.length === 0 && (
                      <tr>
                        <td colSpan={5} className="p-4 text-center text-muted-foreground">{t('no_ssh_tunnels')}</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </Card>
            </div>

            <div>
              <h3 className="text-xs font-medium text-muted-foreground mb-2">{t('active_streams')}</h3>
              <Card className="p-3">
                {(debugInfo?.stream?.activeStreamKeys ?? []).length > 0 ? (
                  <ul className="space-y-1">
                    {debugInfo?.stream?.activeStreamKeys.map((key) => (
                      <li key={key} className="text-xs font-mono">{key}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-muted-foreground">{t('no_active_streams')}</p>
                )}
              </Card>
            </div>
          </TabsContent>

          {/* ── MCP Servers Tab ── */}
          <TabsContent value="mcp" className="mt-0">
            <Card className="p-0 overflow-hidden">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border/40 text-muted-foreground">
                    <th className="text-left p-2 font-medium">{t('name')}</th>
                    <th className="text-left p-2 font-medium">{t('alias')}</th>
                    <th className="text-left p-2 font-medium">{t('source')}</th>
                  </tr>
                </thead>
                <tbody>
                  {(debugInfo?.mcpServers ?? []).map((server: any, i: number) => (
                    <tr key={server.id ?? i} className="border-b border-border/40">
                      <td className="p-2 font-medium">{server.name ?? server.alias ?? '-'}</td>
                      <td className="p-2 font-mono text-muted-foreground">{server.alias ?? '-'}</td>
                      <td className="p-2 text-muted-foreground">{server.source ?? '-'}</td>
                    </tr>
                  ))}
                  {(debugInfo?.mcpServers ?? []).length === 0 && (
                    <tr>
                      <td colSpan={3} className="p-4 text-center text-muted-foreground">{t('no_mcp_servers')}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </Card>
          </TabsContent>

          {/* ── Issues Tab ── */}
          <TabsContent value="issues" className="mt-0">
            <IssuesPanel issues={issues} debugInfo={debugInfo ?? null} />
          </TabsContent>

          {/* ── Onboarding Tab ── */}
          <TabsContent value="onboarding" className="mt-0 space-y-3">
            <Card className="p-4 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-medium">{t('first_run_onboarding')}</h3>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('first_run_onboarding_desc')}
                  </p>
                </div>
                <Badge variant={onboarding?.completedAt ? 'secondary' : 'outline'} className="text-xs">
                  {onboarding?.completedAt ? t('complete') : t('incomplete')}
                </Badge>
              </div>
              <Separator />
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <span className="text-muted-foreground">{t('schema')}</span>
                  <p className="font-mono mt-0.5">{onboarding?.state.schemaVersion ?? '-'}</p>
                </div>
                <div>
                  <span className="text-muted-foreground">{t('completed_at')}</span>
                  <p className="font-mono mt-0.5">{onboarding?.completedAt ?? '-'}</p>
                </div>
                <div>
                  <span className="text-muted-foreground">{t('can_complete')}</span>
                  <p className="font-mono mt-0.5">{onboarding?.canComplete ? t('yes') : t('no')}</p>
                </div>
                <div>
                  <span className="text-muted-foreground">{t('blocking_items')}</span>
                  <p className="font-mono mt-0.5">{onboarding?.blockingItemIds.join(', ') || t('none')}</p>
                </div>
              </div>
              <div className="divide-y divide-border/50 rounded-md border border-border/40">
                {(onboarding?.steps ?? []).map((step) => {
                  const stepItems = (onboarding?.items ?? []).filter((item) => item.stepId === step.id);
                  return (
                    <div key={step.id} className="px-3 py-2 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{onboardingStepLabel(step, to)}</span>
                        <Badge variant="outline" className="font-mono text-xs">{step.status}</Badge>
                      </div>
                      <div className="mt-2 grid gap-1">
                        {stepItems.map((item) => (
                          <div key={item.id} className="flex items-center gap-2 text-muted-foreground">
                            <span className="font-mono">{item.id}</span>
                            <Badge variant={item.required ? 'secondary' : 'outline'} className="text-xs">
                              {item.required ? t('required') : t('optional')}
                            </Badge>
                            <span className="font-mono">{item.status}</span>
                            {item.error && <span className="truncate text-destructive">{localizeOnboardingMessage(item.error, to) ?? item.error}</span>}
                            <span className="truncate">{onboardingItemLabel(item, to)}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" onClick={onPreviewOnboarding}>
                  <EyeIcon className="h-3.5 w-3.5" />
                  {t('preview')}
                </Button>
                <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" onClick={handleResetOnboarding}>
                  <RotateCcwIcon className="h-3.5 w-3.5" />
                  {t('reset_and_open')}
                </Button>
                <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" onClick={handleCompleteOnboarding}>
                  <CheckIcon className="h-3.5 w-3.5" />
                  {t('mark_complete')}
                </Button>
              </div>
            </Card>

            <Card className="p-4 space-y-4">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-medium">{t('feature_tours')}</h3>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {t('feature_tours_desc')}
                  </p>
                </div>
                <Button variant="outline" size="sm" className="h-7 gap-1.5 text-xs" onClick={handleResetTours}>
                  <MapIcon className="h-3.5 w-3.5" />
                  {t('clear_tours')}
                </Button>
              </div>
              <Separator />
              <div className="divide-y divide-border/50 rounded-md border border-border/40">
                {FEATURE_TOURS.map((tour) => {
                  const seenAt = onboarding?.state.tours?.seen?.[tour.id] ?? null;
                  const completedAt = onboarding?.state.tours?.completed?.[tour.id] ?? null;
                  return (
                    <div key={tour.id} className="flex items-center gap-3 px-3 py-2 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">{localizedTourTitle(tour, to)}</div>
                        <div className="truncate text-muted-foreground">{localizedTourDescription(tour, to)}</div>
                      </div>
                      <Badge variant="outline" className="font-mono text-xs">v{tour.version}</Badge>
                      <span className="font-mono text-muted-foreground">
                        {completedAt ? t('tour_completed') : seenAt ? t('tour_seen') : t('tour_new')}
                      </span>
                    </div>
                  );
                })}
              </div>
            </Card>
          </TabsContent>

          {/* ── IPC Log Tab ── */}
          <TabsContent value="ipc" className="mt-0">
            <IpcLogPanel entries={debugInfo?.ipcLog ?? []} />
          </TabsContent>

          {/* ── Runtime Logs Tab ── */}
          <TabsContent value="logs" className="mt-0">
            <RuntimeLogPanel entries={debugInfo?.runtimeLog ?? []} />
          </TabsContent>

          {/* ── Diagnostics Tab — escape hatches ── */}
          <TabsContent value="diagnostics" className="mt-0 space-y-3">
            <DiagnosticsPanel />
          </TabsContent>
        </ScrollArea>
      </Tabs>
    </div>
  );
}

/* ─── Issues Panel ─── */

function IssuesPanel({ issues, debugInfo }: { issues: AppIssue[]; debugInfo: DebugInfo | null }) {
  const { t } = useTranslation('developer');
  const clearIssues = () => {
    void getElectronAPI().clearAppIssues();
  };

  const copyAll = () => {
    void navigator.clipboard?.writeText(JSON.stringify({ issues, debug: debugInfo }, null, 2));
  };

  return (
    <Card className="p-0 overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-border/40 px-3 py-2">
        <span className="text-xs text-muted-foreground">
          {issues.length === 0
            ? t('no_issues_captured')
            : t(issues.length === 1 ? 'captured_issue_count' : 'captured_issue_count_plural', { count: issues.length })}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            className="h-6 gap-1.5 text-xs"
            onClick={copyAll}
            disabled={issues.length === 0}
          >
            <CopyIcon className="h-3 w-3" />
            {t('copy')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 gap-1.5 text-xs"
            onClick={clearIssues}
            disabled={issues.length === 0}
          >
            <Trash2Icon className="h-3 w-3" />
            {t('clear')}
          </Button>
        </div>
      </div>

      {issues.length === 0 ? (
        <div className="p-8 text-center text-xs text-muted-foreground">
          {t('no_captured_issues')}
        </div>
      ) : (
        <div className="divide-y divide-border/40">
          {issues.map((issue) => (
            <IssueRow key={issue.id} issue={issue} debugInfo={debugInfo} />
          ))}
        </div>
      )}
    </Card>
  );
}

function IssueRow({ issue, debugInfo }: { issue: AppIssue; debugInfo: DebugInfo | null }) {
  const { t } = useTranslation('developer');
  const copyIssue = () => {
    void navigator.clipboard?.writeText(JSON.stringify({ issue, debug: debugInfo }, null, 2));
  };

  return (
    <div className="px-3 py-3 text-xs">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={issue.severity === 'critical' || issue.severity === 'error' ? 'destructive' : 'outline'} className="gap-1.5 text-xs">
              <span className={cn('h-1.5 w-1.5 rounded-full', issueSeverityClasses[issue.severity])} />
              {issue.severity}
            </Badge>
            <Badge variant="outline" className="font-mono text-xs">{issue.source}</Badge>
            <span className="font-mono text-muted-foreground">{formatIssueTimestamp(issue.createdAt)}</span>
            {issue.retryable && <Badge variant="secondary" className="text-xs">{t('retryable')}</Badge>}
          </div>
          <div className="mt-2 font-medium">{issue.title}</div>
          <div className="mt-1 wrap-break-word text-muted-foreground">{issue.message}</div>
          {issue.requestId && (
            <div className="mt-1 font-mono text-muted-foreground">{t('request_id', { id: issue.requestId })}</div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button variant="ghost" size="icon" className="h-7 w-7" title={t('copy_issue')} onClick={copyIssue}>
            <CopyIcon className="h-3.5 w-3.5" />
          </Button>
          <Button variant="ghost" size="icon" className="h-7 w-7" title={t('dismiss_issue')} onClick={() => void dismissIssue(issue.id)}>
            <XIcon className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {issue.details !== undefined && (
        <pre className="mt-3 max-h-40 overflow-auto rounded-md border border-border/40 bg-muted/30 p-2 font-mono text-xs leading-relaxed text-muted-foreground">
          {stringifyIssueDetails(issue.details)}
        </pre>
      )}
    </div>
  );
}

function stringifyIssueDetails(details: unknown): string {
  try {
    return JSON.stringify(details, null, 2);
  } catch {
    return String(details);
  }
}

function localizedTourTitle(
  tour: (typeof FEATURE_TOURS)[number],
  t: (key: string) => string,
): string {
  if (tour.id === 'desktop-onboarding-v1') return t('tour_desktop_onboarding_title');
  return tour.title;
}

function localizedTourDescription(
  tour: (typeof FEATURE_TOURS)[number],
  t: (key: string) => string,
): string {
  if (tour.id === 'desktop-onboarding-v1') return t('tour_desktop_onboarding_desc');
  return tour.description;
}

/* ─── IPC Log Panel ─── */

function IpcLogPanel({ entries }: { entries: IpcLogEntry[] }) {
  const { t } = useTranslation('developer');
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [entries.length]);

  const reversed = [...entries].reverse();

  return (
    <Card className="p-0 overflow-hidden">
      <div ref={scrollRef} className="max-h-[500px] overflow-y-auto">
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-card">
            <tr className="border-b border-border/40 text-muted-foreground">
              <th className="text-left p-2 font-medium w-24">{t('time')}</th>
              <th className="text-center p-2 font-medium w-12">{t('direction')}</th>
              <th className="text-left p-2 font-medium">{t('message_type')}</th>
            </tr>
          </thead>
          <tbody>
            {reversed.map((entry, i) => (
              <tr key={`${entry.ts}-${i}`} className="border-b border-border/10 hover:bg-hover">
                <td className="p-2 font-mono text-muted-foreground">{formatTimestamp(entry.ts)}</td>
                <td className="p-2 text-center">
                  {entry.dir === 'in' ? (
                    <ArrowDownIcon className="h-3 w-3 text-info inline-block" />
                  ) : (
                    <ArrowUpIcon className="h-3 w-3 text-success inline-block" />
                  )}
                </td>
                <td className="p-2 font-mono">{entry.type}</td>
              </tr>
            ))}
            {reversed.length === 0 && (
              <tr>
                <td colSpan={3} className="p-4 text-center text-muted-foreground">{t('no_ipc_messages')}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/* ─── Runtime Log Panel ─── */

function RuntimeLogPanel({ entries }: { entries: RuntimeLogEntry[] }) {
  const { t } = useTranslation('developer');
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastCountRef = useRef(0);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Auto-scroll only if the user hasn't scrolled up manually.
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (nearBottom || entries.length < lastCountRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    lastCountRef.current = entries.length;
  }, [entries.length]);

  const copyToClipboard = () => {
    const text = entries
      .map((e) => `${formatTimestamp(e.ts)} [${e.stream}] ${e.text}`)
      .join('\n');
    void navigator.clipboard?.writeText(text);
  };

  return (
    <Card className="p-0 overflow-hidden">
      <div className="flex items-center justify-between px-3 py-2 border-b border-border/40 bg-card sticky top-0 z-10">
        <span className="text-xs text-muted-foreground">
          {entries.length === 0
            ? t('no_log_entries')
            : t(entries.length === 1 ? 'log_entry_count' : 'log_entry_count_plural', { count: entries.length })}
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="h-6 gap-1.5 text-xs"
          onClick={copyToClipboard}
          disabled={entries.length === 0}
        >
          <CopyIcon className="h-3 w-3" />
          {t('copy')}
        </Button>
      </div>
      <div ref={scrollRef} className="max-h-[500px] overflow-y-auto font-mono text-xs">
        {entries.length === 0 ? (
          <div className="p-4 text-center text-muted-foreground">
            {t('waiting_runtime_output')}
          </div>
        ) : (
          entries.map((entry, i) => (
            <div
              key={`${entry.ts}-${i}`}
              className={cn(
                'px-3 py-0.5 whitespace-pre-wrap break-all border-b border-border/5',
                entry.stream === 'stderr' && 'text-destructive/90',
              )}
            >
              <span className="text-muted-foreground/60 mr-2 select-none">
                {formatTimestamp(entry.ts)}
              </span>
              {entry.text}
            </div>
          ))
        )}
      </div>
    </Card>
  );
}

/* ─── Diagnostics panel — last-resort escape hatches ─── */

function DiagnosticsPanel() {
  const { t } = useTranslation('developer');
  const [busy, setBusy] = useState<'reset' | 'copy' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const handleCopy = async () => {
    setBusy('copy');
    setFeedback(null);
    const settled = await settle(async () => {
      const result = await getElectronAPI().runIssueAction({
        id: 'diagnostics.copy',
        issueId: null,
      });
      setFeedback(result.ok ? (result.message ?? t('diagnostics_copied')) : result.error);
    });
    setBusy(null);
    if (!settled.ok) throw settled.error;
  };

  const handleReset = async () => {
    if (!confirming) {
      setConfirming(true);
      return;
    }
    setBusy('reset');
    setFeedback(null);
    // Fire and forget — the handler relaunches the app, so this never resolves.
    void getElectronAPI().runIssueAction({
      id: 'app.reset',
      issueId: null,
    });
  };

  return (
    <Card className="p-4 space-y-4">
      <div>
        <div className="text-sm font-medium">{t('diagnostics')}</div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t('diagnostics_desc')}
        </p>
      </div>

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-3 rounded-md border bg-background/50 p-3">
          <div className="min-w-0">
            <div className="text-sm font-medium">{t('copy_diagnostics')}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {t('copy_diagnostics_desc')}
            </div>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-7 gap-1.5 text-xs"
            disabled={busy !== null}
            onClick={() => void handleCopy()}
          >
            <CopyIcon className="h-3.5 w-3.5" />
            {busy === 'copy' ? t('copying') : t('copy')}
          </Button>
        </div>

        <div className="flex items-start justify-between gap-3 rounded-md border border-destructive/30 bg-destructive/5 p-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-destructive-foreground">{t('reset_start_fresh')}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {t('reset_start_fresh_prefix')} (<code>$CAIRNLY_RUNTIME_HOME</code>),
              {t('reset_start_fresh_suffix')} <strong>{t('reset_start_fresh_warning')}</strong>
            </div>
            {confirming && !busy && (
              <div className="mt-2 rounded-sm bg-destructive/10 p-2 text-xs text-destructive-foreground">
                {t('click_confirm_prefix')} <span className="font-medium">{t('reset_restart')}</span> {t('click_confirm_suffix')}
              </div>
            )}
          </div>
          <Button
            variant="destructive"
            size="sm"
            className="h-7 gap-1.5 text-xs shrink-0"
            disabled={busy !== null}
            onClick={() => void handleReset()}
          >
            <RotateCcwIcon className="h-3.5 w-3.5" />
            {busy === 'reset' ? t('resetting') : confirming ? t('confirm_reset') : t('reset_restart')}
          </Button>
        </div>
      </div>

      {feedback && <div className="text-xs text-muted-foreground">{feedback}</div>}
    </Card>
  );
}
