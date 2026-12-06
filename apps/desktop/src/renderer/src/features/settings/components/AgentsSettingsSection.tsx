import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import {
  CheckCircle2Icon,
  ExternalLinkIcon,
  LoaderIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SquareTerminalIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from 'lucide-react';
import {
  checkAcpAgent,
  deleteAcpAgent,
  signInAcpAgent,
  fetchAcpAgents,
  fetchAcpRegistry,
  installAcpAgent,
  putAcpAgent,
} from 'cairnly-runtime-bindings/api';
import type { AcpAgentCheck, AcpAgentEntry, AcpAgentInput, AcpRegistryAgent } from 'cairnly-runtime-bindings/types';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/ui/dialog';
import { Input } from '@/ui/input';
import { Progress } from '@/ui/progress';
import { Switch } from '@/ui/switch';
import { Textarea } from '@/ui/textarea';
import { cn } from '@/lib/utils';
import { AgentMark } from '@/features/chat/components/agent-mark';
import { InlineTerminal } from '@/features/terminal/components/InlineTerminal';
import { useActiveSpace } from '@/providers/space-provider';
import { SettingsRow, SettingsSection } from './settings-layout';

const agentsKey = (runtimeUrl: string | null) => ['acp-agents', runtimeUrl] as const;
const registryKey = (runtimeUrl: string | null) => ['acp-registry', runtimeUrl] as const;

function lines(text: string): string[] {
  return text.split('\n').map(line => line.trim()).filter(Boolean);
}

function envFromText(text: string): Record<string, string> {
  return Object.fromEntries(
    lines(text)
      .map(line => line.split(/=(.*)/s, 2) as [string, string | undefined])
      .filter(([key]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
      .map(([key, value]) => [key, value ?? '']),
  );
}

function envToText(env: Record<string, string>): string {
  return Object.entries(env).map(([key, value]) => `${key}=${value}`).join('\n');
}

/** A registry id or a label as an agent id the composer accepts. */
function agentId(value: string): string {
  const id = value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 64);
  return id || 'agent';
}

/** An agent Cairnly defines (runtime settings, or one it speaks natively): switched, not removed. */
function builtIn(entry: AcpAgentEntry): boolean {
  return entry.source === 'runtime' || (entry.source === 'native' && !entry.agent_id);
}

/** Another copy of a native agent (a second Claude with its own binary). */
function isCopy(entry: AcpAgentEntry): boolean {
  return entry.source === 'native' && Boolean(entry.agent_id);
}

/** An identifier for a new agent that no other agent here has. */
function freeId(base: string, taken: ReadonlySet<string>): string {
  const id = agentId(base);
  if (!taken.has(id)) return id;
  let n = 2;
  while (taken.has(`${id.slice(0, 60)}-${n}`)) n += 1;
  return `${id.slice(0, 60)}-${n}`;
}

function inputOf(entry: AcpAgentEntry, patch: Partial<AcpAgentInput> = {}): AcpAgentInput {
  return {
    source: entry.source,
    agent_id: entry.agent_id,
    label: builtIn(entry) ? null : entry.label,
    // A native agent's binary is the one the user named, not the one found.
    command: entry.source === 'native' || builtIn(entry) ? entry.command_override : entry.command,
    args: entry.source === 'native' || builtIn(entry) ? [] : entry.args,
    // A native agent keeps its pasted token and an added account's folder.
    env: entry.source === 'runtime' ? {} : entry.env,
    enabled: entry.enabled,
    ...patch,
  };
}

/**
 * Settings › Agents: the coding agents that can run a chat through the Agent
 * Client Protocol, as T3 Code's providers page has them: any agent from the
 * official ACP registry (installed on the Space's machine with one click), any
 * local ACP command, and any the runtime's own settings define. Each can be
 * switched off, checked (does it start, is it signed in), edited or removed.
 */
export function AgentsSettingsSection({ runtimeUrl }: { runtimeUrl: string | null }) {
  const { t } = useTranslation('settings');
  const queryClient = useQueryClient();
  const [browsing, setBrowsing] = useState(false);
  const [addingLocal, setAddingLocal] = useState(false);
  const agents = useQuery({
    queryKey: agentsKey(runtimeUrl),
    queryFn: () => fetchAcpAgents(runtimeUrl!),
    enabled: Boolean(runtimeUrl),
  });
  const changed = async () => {
    await queryClient.invalidateQueries({ queryKey: agentsKey(runtimeUrl) });
    await queryClient.invalidateQueries({ queryKey: registryKey(runtimeUrl) });
    // The composer's harness list and each harness's options.
    await queryClient.invalidateQueries({ queryKey: ['execution-harnesses'] });
    await queryClient.invalidateQueries({ queryKey: ['execution-harness-options'] });
  };

  return (
    <>
      <SettingsSection
        title={t('agents_title')}
        description={t('agents_desc')}
        searchId="agents-list"
        headerAction={(
          <>
            <Button size="sm" variant="outline" onClick={() => setAddingLocal(true)}>
              <SquareTerminalIcon data-icon="inline-start" />
              {t('agents_add_local')}
            </Button>
            <Button size="sm" onClick={() => setBrowsing(true)}>
              <PlusIcon data-icon="inline-start" />
              {t('agents_add_registry')}
            </Button>
          </>
        )}
      >
        {agents.isPending ? (
          <SettingsRow title={t('agents_loading')} control={<LoaderIcon className="size-4 animate-spin text-muted-foreground" />} />
        ) : agents.error ? (
          <SettingsRow
            title={t('agents_load_failed')}
            description={agents.error.message}
            control={<Button size="sm" variant="outline" onClick={() => void agents.refetch()}>{t('agents_retry')}</Button>}
          />
        ) : agents.data.length === 0 ? (
          <SettingsRow title={t('agents_empty')} />
        ) : (
          <AgentList agents={agents.data} runtimeUrl={runtimeUrl!} onChanged={changed} />
        )}
      </SettingsSection>
      {runtimeUrl && (
        <RegistryDialog
          open={browsing}
          onOpenChange={setBrowsing}
          runtimeUrl={runtimeUrl}
          onChanged={changed}
        />
      )}
      {runtimeUrl && (
        <AgentEditor
          open={addingLocal}
          onOpenChange={setAddingLocal}
          runtimeUrl={runtimeUrl}
          entry={null}
          onChanged={changed}
        />
      )}
    </>
  );
}

/** Each status as T3 Code's providers mark theirs: a dot by the name. */
const STATUS_DOT: Record<AcpAgentEntry['status'], string> = {
  ready: 'bg-success',
  disabled: 'bg-muted-foreground/40',
  not_installed: 'bg-info',
  not_found: 'bg-warning',
  unsupported: 'bg-warning',
};

/**
 * The agents beside the selected one's detail, as T3 Code's providers page
 * lays them out: a list of names with their status and switch on the left,
 * everything about the picked agent on the right (stacked when narrow).
 */
function AgentList({ agents, runtimeUrl, onChanged }: {
  agents: AcpAgentEntry[];
  runtimeUrl: string;
  onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation('settings');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = agents.find(entry => entry.id === selectedId) ?? agents[0] ?? null;
  const takenIds = useMemo(() => new Set(agents.map(entry => entry.id)), [agents]);
  return (
    <div className="@container/agents">
      <div className="@min-[36rem]/agents:grid @min-[36rem]/agents:grid-cols-[13rem_minmax(0,1fr)]">
        <div
          role="listbox"
          aria-label={t('agents_title')}
          className="divide-y divide-border/50 border-b border-border/60 bg-muted/10 @min-[36rem]/agents:border-r @min-[36rem]/agents:border-b-0"
        >
          {agents.map(entry => (
            <AgentListRow
              key={entry.id}
              entry={entry}
              selected={entry.id === selected?.id}
              onSelect={() => setSelectedId(entry.id)}
              runtimeUrl={runtimeUrl}
              onChanged={onChanged}
            />
          ))}
        </div>
        {selected && (
          <AgentDetail
            key={selected.id}
            entry={selected}
            runtimeUrl={runtimeUrl}
            onChanged={onChanged}
            takenIds={takenIds}
            onAdded={setSelectedId}
          />
        )}
      </div>
    </div>
  );
}

function AgentListRow({ entry, selected, onSelect, runtimeUrl, onChanged }: {
  entry: AcpAgentEntry;
  selected: boolean;
  onSelect: () => void;
  runtimeUrl: string;
  onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation('settings');
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => putAcpAgent(runtimeUrl, entry.id, inputOf(entry, { enabled })),
    onSuccess: onChanged,
  });
  return (
    <div
      data-acp-agent={entry.id}
      className={cn('flex items-center gap-2 px-3 py-2.5 transition-colors', selected ? 'bg-foreground/[0.06]' : 'hover:bg-foreground/[0.03]')}
    >
      <button
        type="button"
        role="option"
        aria-selected={selected}
        onClick={onSelect}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-sm text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <AgentMark harnessId={entry.id} icon={entry.icon} className="size-4 text-foreground/80" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm">{entry.label}</span>
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', STATUS_DOT[entry.status])} />
            {t(`agents_status_${entry.status}`)}
          </span>
        </span>
      </button>
      <Switch
        checked={entry.enabled}
        disabled={toggle.isPending}
        onCheckedChange={enabled => toggle.mutate(enabled)}
        aria-label={t('agents_enable', { name: entry.label })}
      />
    </div>
  );
}

/** One fact about the agent: a label on the left, the value beside it. */
function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 text-xs @min-[32rem]/agents:grid-cols-[6rem_minmax(0,1fr)] @min-[32rem]/agents:gap-3">
      <div className="text-muted-foreground">{label}</div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

/**
 * Everything about one agent. Its sign-in is checked as soon as it is shown
 * (and kept for minutes), so it says who it is signed in as, or that it is
 * not, without a click; the sign-in methods appear only when they are needed,
 * or when asked for to switch accounts.
 */
function AgentDetail({ entry, runtimeUrl, onChanged, takenIds, onAdded }: {
  entry: AcpAgentEntry;
  runtimeUrl: string;
  onChanged: () => Promise<void>;
  takenIds: ReadonlySet<string>;
  onAdded: (id: string) => void;
}) {
  const { t } = useTranslation('settings');
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  // Adding another copy of this agent, with its own binary.
  const [copying, setCopying] = useState(false);
  // The installer's terminal, open until the CLI is found.
  const [installing, setInstalling] = useState(false);
  // Signing in again while signed in: another account.
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checkKey = ['acp-agent-check', runtimeUrl, entry.id] as const;
  const check = useQuery({
    queryKey: checkKey,
    queryFn: () => checkAcpAgent(runtimeUrl, entry.id),
    enabled: entry.enabled && entry.status === 'ready',
    staleTime: 5 * 60_000,
    retry: false,
  });
  const setCheck = (next: AcpAgentCheck) => {
    queryClient.setQueryData(checkKey, next);
    if (next.ready) setSwitching(false);
  };
  const install = useMutation({
    mutationFn: () => installAcpAgent(runtimeUrl, entry.id),
    onSuccess: onChanged,
    onError: failure => setError(failure.message),
  });
  const remove = useMutation({
    mutationFn: () => deleteAcpAgent(runtimeUrl, entry.id),
    onSuccess: onChanged,
    onError: failure => setError(failure.message),
  });
  const result = check.data;
  const source = entry.source === 'registry'
    ? t('agents_source_registry', { version: entry.version ?? '' })
    : t(`agents_source_${entry.source}`);
  const version = result?.agent_version ?? (entry.source === 'registry' ? null : entry.version);
  const signIn = result && result.auth_methods.length > 0 && (!result.ready || switching);

  return (
    <div className="min-w-0 space-y-4 p-4" data-agent-detail={entry.id}>
      <div className="flex flex-wrap items-start gap-3">
        <AgentMark harnessId={entry.id} icon={entry.icon} className="mt-0.5 size-5 text-foreground/80" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="truncate text-sm font-medium">{entry.label}</h3>
            {version && <code className="shrink-0 text-xs text-muted-foreground">{version}</code>}
          </div>
          <p className="text-xs text-muted-foreground">
            {source}
            {entry.description ? ` · ${entry.description}` : ''}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {entry.source !== 'runtime' && (
            <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>{t('agents_edit')}</Button>
          )}
          {entry.source === 'native' && !entry.agent_id && (
            <Button size="sm" variant="ghost" onClick={() => setCopying(true)}>
              <PlusIcon data-icon="inline-start" />
              {t('agents_add_copy')}
            </Button>
          )}
          {entry.website && (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t('agents_website')}
              render={<a href={entry.website} target="_blank" rel="noreferrer" />}
            >
              <ExternalLinkIcon />
            </Button>
          )}
          {!builtIn(entry) && (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t('agents_remove', { name: entry.label })}
              onClick={() => remove.mutate()}
              disabled={remove.isPending}
            >
              <Trash2Icon />
            </Button>
          )}
        </div>
      </div>

      <div className="space-y-2.5">
        <DetailRow label={t('agents_detail_status')}>
          <AgentStatus
            entry={entry}
            check={result ?? null}
            checking={check.isFetching}
            failure={check.error}
            onRecheck={() => void check.refetch()}
            onSwitch={result?.ready && result.auth_methods.length > 0 ? () => setSwitching(open => !open) : undefined}
            onInstall={() => (entry.status === 'not_installed' ? install.mutate() : setInstalling(true))}
            installing={install.isPending}
          />
        </DetailRow>
        {entry.command && (
          <DetailRow label={t('agents_detail_binary')}>
            <code className="break-all font-mono text-xs">{entry.command}</code>
            {entry.command_override && <span className="text-muted-foreground"> · {t('agents_detail_binary_set')}</span>}
          </DetailRow>
        )}
        {entry.account_env && entry.env[entry.account_env] && (
          <DetailRow label={t('agents_detail_folder')}>
            <code className="break-all font-mono text-xs">{entry.env[entry.account_env]}</code>
          </DetailRow>
        )}
        {result && result.usage && result.usage.length > 0 && (
          <DetailRow label={t('agents_detail_usage')}>
            <UsageLimits usage={result.usage} />
          </DetailRow>
        )}
      </div>

      {installing && entry.install_command && (
        <InstallPanel entry={entry} runtimeUrl={runtimeUrl} onChanged={onChanged} onChecked={setCheck} />
      )}
      {signIn && (
        <SignInPanel
          entry={entry}
          check={result}
          runtimeUrl={runtimeUrl}
          onChanged={onChanged}
          onChecked={setCheck}
        />
      )}
      {error && <p className="text-xs text-destructive">{error}</p>}
      <AgentEditor
        open={editing}
        onOpenChange={setEditing}
        runtimeUrl={runtimeUrl}
        entry={entry}
        onChanged={onChanged}
      />
      {copying && (
        <AgentEditor
          open={copying}
          onOpenChange={setCopying}
          runtimeUrl={runtimeUrl}
          entry={null}
          copyOf={entry}
          takenIds={takenIds}
          onChanged={onChanged}
          onAdded={onAdded}
        />
      )}
    </div>
  );
}

/** Whether the agent can run a chat, and as whom: T3 Code's "Authenticated as …". */
function AgentStatus({ entry, check, checking, failure, onRecheck, onSwitch, onInstall, installing }: {
  entry: AcpAgentEntry;
  check: AcpAgentCheck | null;
  checking: boolean;
  failure: Error | null;
  onRecheck: () => void;
  onSwitch?: () => void;
  onInstall: () => void;
  installing: boolean;
}) {
  const { t } = useTranslation('settings');
  // The CLI is missing whether or not the agent is on: offer its installer either way.
  const missing = Boolean(entry.install_command);
  if (!entry.enabled && !missing) {
    return <span className="text-muted-foreground">{t('agents_detail_off')}</span>;
  }
  if (entry.status !== 'ready') {
    return (
      <span className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1.5 text-warning">
          <TriangleAlertIcon className="size-3.5 shrink-0" />
          {missing ? t('agents_cli_missing', { name: entry.label }) : entry.reason ?? t(`agents_status_${entry.status}`)}
        </span>
        {(entry.status === 'not_installed' || missing) && (
          <Button size="xs" variant="outline" onClick={onInstall} disabled={installing}>
            {installing && <LoaderIcon data-icon="inline-start" className="animate-spin" />}
            {installing ? t('agents_installing') : t('agents_install')}
          </Button>
        )}
      </span>
    );
  }
  const recheck = (
    <Button size="xs" variant="ghost" onClick={onRecheck} disabled={checking}>
      {checking && <LoaderIcon data-icon="inline-start" className="animate-spin" />}
      {t('agents_check_again')}
    </Button>
  );
  if (!check) {
    return failure ? (
      <span className="flex flex-wrap items-center gap-2">
        <span className="text-destructive">{failure.message}</span>
        {recheck}
      </span>
    ) : (
      <span className="flex items-center gap-1.5 text-muted-foreground" data-agent-check="checking">
        <LoaderIcon className="size-3.5 animate-spin" />
        {t('agents_checking')}
      </span>
    );
  }
  if (check.ready) {
    return (
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1" data-agent-check="ready">
        <span className="flex min-w-0 items-center gap-1.5">
          <CheckCircle2Icon className="size-3.5 shrink-0 text-success" />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {check.account ? t('agents_signed_in_as', { account: check.account }) : t('agents_signed_in')}
            {check.plan ? ` · ${check.plan}` : ''}
          </span>
        </span>
        {recheck}
        {onSwitch && (
          <Button size="xs" variant="ghost" onClick={onSwitch}>{t('agents_sign_in_again')}</Button>
        )}
      </span>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-2" data-agent-check={check.needs_sign_in ? 'sign-in' : 'error'}>
      <span className="flex items-center gap-1.5 text-warning">
        <TriangleAlertIcon className="size-3.5 shrink-0" />
        {check.needs_sign_in ? t('agents_not_signed_in') : check.error}
      </span>
      {recheck}
    </span>
  );
}

/**
 * A native agent's CLI is missing: its official installer, typed into a
 * terminal for the user to run (or shown, on a remote Space). Checking again
 * looks for the CLI and, once found, checks its sign-in, so the sign-in
 * options follow straight away.
 */
function InstallPanel({ entry, runtimeUrl, onChanged, onChecked }: {
  entry: AcpAgentEntry;
  runtimeUrl: string;
  onChanged: () => Promise<void>;
  onChecked: (check: AcpAgentCheck) => void;
}) {
  const { t } = useTranslation('settings');
  const { activeSpace } = useActiveSpace();
  const command = entry.install_command ?? '';
  const recheck = useMutation({
    mutationFn: async () => {
      await onChanged();
      return checkAcpAgent(runtimeUrl, entry.id);
    },
    onSuccess: onChecked,
  });
  return (
    <div className="space-y-2 rounded-lg border border-border/60 p-3 text-xs" data-agent-install>
      {activeSpace.kind === 'local' ? (
        <>
          <p className="text-muted-foreground">{t('agents_install_cli_hint', { name: entry.label })}</p>
          <InlineTerminal key={command} initialCommand={command} height={200} />
        </>
      ) : (
        <>
          <p className="text-muted-foreground">{t('agents_install_cli_remote', { name: entry.label })}</p>
          <code className="block break-all font-mono text-2xs text-muted-foreground">{command}</code>
        </>
      )}
      {recheck.error && <p className="text-destructive">{recheck.error.message}</p>}
      <div className="flex justify-end">
        <Button size="sm" variant="ghost" onClick={() => recheck.mutate()} disabled={recheck.isPending}>
          {recheck.isPending && <LoaderIcon data-icon="inline-start" className="animate-spin" />}
          {t('agents_check_again')}
        </Button>
      </div>
    </div>
  );
}

/** The agent's own usage limits, as its account reports them. */
function UsageLimits({ usage }: { usage: NonNullable<AcpAgentCheck['usage']> }) {
  const { t, i18n } = useTranslation('settings');
  return (
    <span className="flex flex-col gap-1">
      {usage.map(limit => (
        <span key={limit.name} className="flex items-center gap-2 text-muted-foreground" data-agent-usage={limit.name}>
          <span className="w-24 shrink-0">{limit.name}</span>
          <Progress value={Math.min(100, limit.used_percent)} className="h-1.5 w-24" />
          <span>
            {t('agents_usage_used', { percent: Math.round(limit.used_percent) })}
            {limit.resets_at
              ? ` · ${t('agents_usage_resets', {
                  when: new Date(limit.resets_at * 1000).toLocaleString(i18n.language, {
                    weekday: 'short', hour: '2-digit', minute: '2-digit',
                  }),
                })}`
              : ''}
          </span>
        </span>
      ))}
    </span>
  );
}

/**
 * The agent's own ways to sign in, offered in place: an `agent` method signs
 * in when asked (its own browser flow), a `terminal` method's command opens
 * in a terminal here, ready to run, and an `env_var` method names the
 * variables to add in Edit and where to get them.
 */
function SignInPanel({ entry, check, runtimeUrl, onChanged, onChecked }: {
  entry: AcpAgentEntry;
  check: AcpAgentCheck;
  runtimeUrl: string;
  onChanged: () => Promise<void>;
  onChecked: (check: AcpAgentCheck) => void;
}) {
  const { t } = useTranslation('settings');
  const { activeSpace } = useActiveSpace();
  const [terminal, setTerminal] = useState<string | null>(null);
  const signIn = useMutation({
    mutationFn: (methodId: string) => signInAcpAgent(runtimeUrl, entry.id, methodId),
    onSuccess: onChecked,
  });
  const recheck = useMutation({ mutationFn: () => checkAcpAgent(runtimeUrl, entry.id), onSuccess: onChecked });
  return (
    <div className="space-y-2 rounded-lg border border-border/60 p-3 text-xs" data-agent-sign-in>
      {check.auth_methods.map(method => (
        <div key={method.id} className="flex flex-wrap items-center justify-between gap-2" data-auth-method={method.type}>
          <div className="min-w-0">
            <div className="font-medium">{method.name}</div>
            {method.description && <div className="text-muted-foreground">{method.description}</div>}
            {method.type === 'env_var' && method.link && (
              <a className="text-muted-foreground underline" href={method.link} target="_blank" rel="noreferrer">
                {t('agents_sign_in_get_key')}
              </a>
            )}
            {method.type === 'env_var' && (
              <TokenFields
                entry={entry}
                names={method.vars.map(item => item.name)}
                runtimeUrl={runtimeUrl}
                onChanged={onChanged}
                onChecked={onChecked}
              />
            )}
            {method.type === 'terminal' && activeSpace.kind !== 'local' && method.command && (
              <code className="mt-1 block break-all font-mono text-2xs text-muted-foreground">{method.command}</code>
            )}
          </div>
          {method.type === 'agent' && (
            <Button size="sm" onClick={() => signIn.mutate(method.id)} disabled={signIn.isPending}>
              {signIn.isPending && signIn.variables === method.id && <LoaderIcon data-icon="inline-start" className="animate-spin" />}
              {t('agents_sign_in')}
            </Button>
          )}
          {method.type === 'terminal' && method.command && activeSpace.kind === 'local' && (
            <Button size="sm" variant="outline" onClick={() => setTerminal(method.command ?? null)}>
              <SquareTerminalIcon data-icon="inline-start" />
              {t('agents_sign_in_terminal')}
            </Button>
          )}
        </div>
      ))}
      {check.sign_in_prompt?.url && (
        <div className="space-y-1 rounded-md bg-muted/50 p-2" data-agent-sign-in-prompt>
          <p className="text-muted-foreground">
            {check.sign_in_prompt.code ? t('agents_sign_in_code') : t('agents_sign_in_open_hint')}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {check.sign_in_prompt.code && (
              <code className="rounded bg-background px-2 py-1 font-mono text-sm tracking-widest select-all">
                {check.sign_in_prompt.code}
              </code>
            )}
            <Button
              size="sm"
              variant="outline"
              render={<a href={check.sign_in_prompt.url} target="_blank" rel="noreferrer" />}
            >
              <ExternalLinkIcon data-icon="inline-start" />
              {t('agents_sign_in_open')}
            </Button>
          </div>
        </div>
      )}
      {terminal && (
        <div className="space-y-1">
          <p className="text-muted-foreground">{t('agents_sign_in_terminal_hint')}</p>
          <InlineTerminal key={terminal} initialCommand={terminal} height={200} />
        </div>
      )}
      {signIn.error && <p className="text-destructive">{signIn.error.message}</p>}
      <div className="flex justify-end">
        <Button size="sm" variant="ghost" onClick={() => recheck.mutate()} disabled={recheck.isPending}>
          {recheck.isPending && <LoaderIcon data-icon="inline-start" className="animate-spin" />}
          {t('agents_check_again')}
        </Button>
      </div>
    </div>
  );
}

/** A sign-in that needs no browser: paste a token, kept with the agent, then check again. */
function TokenFields({ entry, names, runtimeUrl, onChanged, onChecked }: {
  entry: AcpAgentEntry;
  names: string[];
  runtimeUrl: string;
  onChanged: () => Promise<void>;
  onChecked: (check: AcpAgentCheck) => void;
}) {
  const { t } = useTranslation('settings');
  const [values, setValues] = useState<Record<string, string>>({});
  const save = useMutation({
    mutationFn: async () => {
      await putAcpAgent(runtimeUrl, entry.id, inputOf(entry, { env: { ...entry.env, ...values } }));
      await onChanged();
      return checkAcpAgent(runtimeUrl, entry.id);
    },
    onSuccess: onChecked,
  });
  const filled = names.some(name => values[name]?.trim());
  return (
    <form
      className="mt-1.5 flex flex-wrap items-center gap-2"
      onSubmit={event => { event.preventDefault(); if (filled) save.mutate(); }}
      data-agent-token
    >
      {names.map(name => (
        <Input
          key={name}
          type="password"
          autoComplete="off"
          aria-label={name}
          placeholder={name}
          value={values[name] ?? ''}
          onChange={event => setValues(current => ({ ...current, [name]: event.target.value }))}
          className="h-7 min-w-48 flex-1 font-mono text-xs"
        />
      ))}
      <Button type="submit" size="sm" variant="outline" disabled={!filled || save.isPending}>
        {save.isPending && <LoaderIcon data-icon="inline-start" className="animate-spin" />}
        {t('agents_save')}
      </Button>
      {save.error && <p className="w-full text-destructive">{save.error.message}</p>}
    </form>
  );
}

function RegistryDialog({ open, onOpenChange, runtimeUrl, onChanged }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  runtimeUrl: string;
  onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation('settings');
  const [query, setQuery] = useState('');
  const [refresh, setRefresh] = useState(false);
  const registry = useQuery({
    queryKey: [...registryKey(runtimeUrl), refresh],
    queryFn: () => fetchAcpRegistry(runtimeUrl, refresh),
    enabled: open,
    staleTime: 5 * 60_000,
  });
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (registry.data ?? []).filter(agent => !needle
      || agent.name.toLowerCase().includes(needle)
      || agent.id.includes(needle)
      || agent.description.toLowerCase().includes(needle));
  }, [registry.data, query]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t('agents_registry_title')}</DialogTitle>
          <DialogDescription>{t('agents_registry_desc')}</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              autoFocus
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder={t('agents_registry_search')}
              className="pl-8"
              aria-label={t('agents_registry_search')}
            />
          </div>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t('agents_registry_refresh')}
            onClick={() => setRefresh(value => !value)}
            disabled={registry.isFetching}
          >
            <RefreshCwIcon className={cn(registry.isFetching && 'animate-spin')} />
          </Button>
        </div>
        <div className="-mx-2 max-h-[min(28rem,60vh)] overflow-y-auto px-2" data-acp-registry>
          {registry.isPending ? (
            <p className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
              <LoaderIcon className="size-4 animate-spin" />{t('agents_registry_loading')}
            </p>
          ) : registry.error ? (
            <p className="py-6 text-sm text-destructive">{registry.error.message}</p>
          ) : shown.length === 0 ? (
            <p className="py-6 text-sm text-muted-foreground">{t('agents_registry_empty')}</p>
          ) : (
            <ul className="divide-y divide-border/60">
              {shown.map(agent => (
                <RegistryRow key={agent.id} agent={agent} runtimeUrl={runtimeUrl} onChanged={onChanged} />
              ))}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function RegistryRow({ agent, runtimeUrl, onChanged }: {
  agent: AcpRegistryAgent;
  runtimeUrl: string;
  onChanged: () => Promise<void>;
}) {
  const { t } = useTranslation('settings');
  const [error, setError] = useState<string | null>(null);
  const add = useMutation({
    mutationFn: async () => {
      const id = agentId(agent.id);
      await putAcpAgent(runtimeUrl, id, { source: 'registry', agent_id: agent.id, enabled: true });
      // Installed straight away, as T3 Code prepares an agent when it is added.
      return installAcpAgent(runtimeUrl, id);
    },
    onMutate: () => setError(null),
    onSettled: onChanged,
    onError: failure => setError(failure.message),
  });
  const label = agent.added || add.isSuccess ? t('agents_registry_added')
    : add.isPending ? (agent.distribution === 'binary' ? t('agents_registry_downloading') : t('agents_registry_installing'))
      : t('agents_registry_add');
  return (
    <li className="flex items-start gap-3 py-3" data-acp-registry-agent={agent.id}>
      <AgentMark harnessId={agent.id} icon={agent.icon} className="mt-0.5 size-5 text-foreground/80" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm font-medium">
          <span className="truncate">{agent.name}</span>
          <span className="shrink-0 text-xs font-normal text-muted-foreground">{agent.version}</span>
          {agent.distribution && <Badge size="sm" variant="outline">{agent.distribution}</Badge>}
        </div>
        <p className="line-clamp-2 text-xs text-muted-foreground">{agent.description}</p>
        {!agent.installable && agent.reason && <p className="text-xs text-warning">{agent.reason}</p>}
        {error && <p className="text-xs text-destructive">{error}</p>}
      </div>
      <Button
        size="sm"
        variant={agent.added || add.isSuccess ? 'ghost' : 'outline'}
        disabled={!agent.installable || agent.added || add.isPending || add.isSuccess}
        onClick={() => add.mutate()}
      >
        {add.isPending && <LoaderIcon data-icon="inline-start" className="animate-spin" />}
        {label}
      </Button>
    </li>
  );
}

function AgentEditor({ open, onOpenChange, runtimeUrl, entry, copyOf, takenIds, onChanged, onAdded }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  runtimeUrl: string;
  /** null adds a local command, or with ``copyOf`` another copy of that agent. */
  entry: AcpAgentEntry | null;
  copyOf?: AcpAgentEntry;
  takenIds?: ReadonlySet<string>;
  onChanged: () => Promise<void>;
  /** A new account was saved: show it, ready to sign in. */
  onAdded?: (id: string) => void;
}) {
  const { t } = useTranslation('settings');
  const [label, setLabel] = useState(entry?.label ?? '');
  const native = entry?.source === 'native' || Boolean(copyOf);
  // Another account of an agent is named by the user; its binary is optional.
  const copy = Boolean(copyOf) || (entry !== null && isCopy(entry));
  const [command, setCommand] = useState((native ? entry?.command_override : entry?.command) ?? '');
  // The variable naming this agent's config folder, and the folder chosen for it.
  const accountEnv = (entry ?? copyOf)?.source === 'native' ? (entry ?? copyOf)?.account_env ?? null : null;
  const [folder, setFolder] = useState((accountEnv && entry?.env[accountEnv]) || '');
  const [args, setArgs] = useState((entry?.args ?? []).join('\n'));
  const [env, setEnv] = useState(envToText(entry?.env ?? {}));
  const [error, setError] = useState<string | null>(null);
  const registry = entry?.source === 'registry';
  const save = useMutation({
    mutationFn: () => {
      const folderEnv = accountEnv && folder.trim() ? { [accountEnv]: folder.trim() } : {};
      if (copyOf) {
        const name = label.trim() || t('agents_copy_default_name', { name: copyOf.label });
        return putAcpAgent(runtimeUrl, freeId(name, takenIds ?? new Set()), {
          source: 'native',
          agent_id: copyOf.id,
          label: name,
          command: command.trim() || null,
          env: folderEnv,
          enabled: true,
        });
      }
      if (entry?.source === 'native') {
        const others = Object.entries(entry.env).filter(([name]) => name !== accountEnv);
        return putAcpAgent(runtimeUrl, entry.id, inputOf(entry, {
          command: command.trim() || null,
          env: { ...Object.fromEntries(others), ...folderEnv },
          ...(copy ? { label: label.trim() || entry.label } : {}),
        }));
      }
      const input: AcpAgentInput = {
        source: entry?.source ?? 'local',
        agent_id: entry?.agent_id,
        label: label.trim() || null,
        command: command.trim() || null,
        args: lines(args),
        env: envFromText(env),
        enabled: entry?.enabled ?? true,
      };
      return putAcpAgent(runtimeUrl, entry?.id ?? agentId(label || command), input);
    },
    onSuccess: async added => {
      await onChanged();
      if (copyOf) onAdded?.(added.id);
      onOpenChange(false);
    },
    onError: failure => setError(failure.message),
  });
  const canSave = registry || native || command.trim().length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {copyOf
              ? t('agents_copy_title', { name: copyOf.label })
              : entry ? t('agents_edit_title', { name: entry.label }) : t('agents_local_title')}
          </DialogTitle>
          <DialogDescription>
            {copyOf
              ? t('agents_copy_desc', { name: copyOf.label })
              : native ? t('agents_edit_native_desc') : registry ? t('agents_edit_registry_desc') : t('agents_local_desc')}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={event => { event.preventDefault(); if (canSave) save.mutate(); }}
        >
          {(!native || copy) && (
            <label className="block space-y-1 text-xs">
              <span className="font-medium">{t('agents_field_label')}</span>
              <Input
                value={label}
                onChange={event => setLabel(event.target.value)}
                placeholder={copyOf ? t('agents_copy_default_name', { name: copyOf.label }) : t('agents_field_label_placeholder')}
              />
            </label>
          )}
          <label className="block space-y-1 text-xs">
            <span className="font-medium">
              {native ? t('agents_field_binary') : registry ? t('agents_field_command_override') : t('agents_field_command')}
            </span>
            <Input
              value={command}
              onChange={event => setCommand(event.target.value)}
              placeholder={
                copyOf
                  ? t('agents_copy_binary_placeholder', { name: copyOf.label })
                  : native && entry
                  ? (entry.command_override ? undefined : entry.command) ?? t('agents_field_binary_placeholder')
                  : registry ? t('agents_field_command_override_placeholder') : 'my-agent'
              }
              className="font-mono"
            />
          </label>
          {accountEnv && (
            <label className="block space-y-1 text-xs">
              <span className="font-medium">{t('agents_field_folder')}</span>
              <Input
                value={folder}
                onChange={event => setFolder(event.target.value)}
                placeholder={t(copy ? 'agents_field_folder_managed' : 'agents_field_folder_default')}
                className="font-mono"
              />
              <span className="block text-muted-foreground">{t('agents_field_folder_hint', { variable: accountEnv })}</span>
            </label>
          )}
          {!native && (
            <>
              <label className="block space-y-1 text-xs">
                <span className="font-medium">{t('agents_field_args')}</span>
                <Textarea value={args} onChange={event => setArgs(event.target.value)} rows={2} placeholder="--acp" className="font-mono" />
              </label>
              <label className="block space-y-1 text-xs">
                <span className="font-medium">{t('agents_field_env')}</span>
                <Textarea value={env} onChange={event => setEnv(event.target.value)} rows={3} placeholder="API_KEY=…" className="font-mono" />
                <span className="block text-muted-foreground">{t('agents_field_env_hint')}</span>
              </label>
            </>
          )}
          {error && <p className="text-xs text-destructive">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>{t('agents_cancel')}</Button>
            <Button type="submit" disabled={!canSave || save.isPending}>
              {save.isPending && <LoaderIcon data-icon="inline-start" className="animate-spin" />}
              {entry ? t('agents_save') : t('agents_add')}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
