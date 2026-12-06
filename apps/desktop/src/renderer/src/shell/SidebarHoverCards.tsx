/**
 * Sidebar hover cards: a quick read of a chat's stats or a project's status
 * without opening it. Card bodies mount only while their card is shown, so
 * the per-chat live subscriptions they use cost nothing for the hundreds of
 * rows at rest.
 */

import { useEffect, useMemo, useState, type ReactElement, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowDown,
  ArrowUp,
  CircleAlert,
  Clock,
  Coins,
  Cpu,
  FileDiff,
  Folder,
  FolderGit2,
  Gauge,
  GitBranch,
  MessageCircle,
  Pin,
  Server,
  Settings,
  SquareTerminal,
  SplitIcon,
} from 'lucide-react';
import type { ChatSummary } from 'cairnly-runtime-bindings/types';
import type { WorkspaceAppearance } from '@shared/workspace-appearance';
import type { WorkspaceGitIdentity, WorkspaceGitRemote } from '@shared/workspace-types';
import type { GitStatus } from '@shared/git-types';
import { Button } from '@/ui/button';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/ui/hover-card';
import { cn } from '@/lib/utils';
import { formatTimestamp } from '@/lib/date';
import { formatTokenCount } from '@/lib/format-tokens';
import { useTimestampCopy } from '@/hooks/use-timestamp-copy';
import {
  useBackgroundTaskCounts,
  useChatUsage,
  useStreamingStatus,
} from '@/features/chat/hooks/use-stream-state';
import { useStoreLlms } from '@/features/chat/hooks/use-llm-registry';
import { chatErrorMessage } from '@/features/chat/lib/chat-error';
import { formatWorkDuration } from '@/features/chat/components/message-bubble/assistant-message-layout';
import { useGitResource } from '@/features/git/hooks/use-git-resource';
import { useWorkspaceChats } from '@/features/workspace/hooks/use-workspace-chats';
import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import { useRemoteHosts } from '@/features/workspace/hooks/use-remote-hosts';

import { isWorkspaceGitWorktree } from './sidebar-workspace-order';
import { WorkspaceIcon } from '@/features/workspace/components/WorkspaceIcon';
import { abbreviateHomePath, compactPath } from '@/lib/display-path';
import {
  ChatAttentionIndicator,
  chatNotificationLabel,
} from '@/features/notifications/components/ChatAttentionIndicator';
import { countChatAttention } from '@/features/notifications/chat-attention';
import { useChatAttentionItems } from '@/features/notifications/hooks/use-chat-attention-items';
import type { ChatNotificationCategory } from '@/features/notifications/notification-ui-state';

const CHAT_HOVER_OPEN_DELAY_MS = 550;
const WORKSPACE_HOVER_OPEN_DELAY_MS = 450;
const HOVER_CLOSE_DELAY_MS = 90;

// ── Shell ────────────────────────────────────────────────────────────────────

type SidebarRowHoverCardProps = {
  /** The row element; becomes the hover trigger. */
  children: ReactElement;
  /** Rendered only while the card is open. */
  renderContent: () => ReactNode;
  /** Closes and blocks the card, e.g. while a row menu is open. */
  suppressed?: boolean;
  openDelay?: number;
  label: string;
  /** Overrides the card's width/padding, e.g. the menu-style project card. */
  contentClassName?: string;
};

export function SidebarRowHoverCard({
  children,
  renderContent,
  suppressed = false,
  openDelay = CHAT_HOVER_OPEN_DELAY_MS,
  label,
  contentClassName,
}: SidebarRowHoverCardProps) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (suppressed) setOpen(false);
  }, [suppressed]);

  return (
    <HoverCard
      open={open && !suppressed}
      onOpenChange={(next) => {
        if (!next || !suppressed) setOpen(next);
      }}
      openDelay={openDelay}
      closeDelay={HOVER_CLOSE_DELAY_MS}
    >
      <HoverCardTrigger render={children} />
      <HoverCardContent
        side="right"
        align="start"
        sideOffset={12}
        collisionPadding={8}
        aria-label={label}
        className={cn(
          // T3's thread card: as wide as its rows need, up to 20rem.
          'w-max min-w-56 max-w-80 p-3 normal-case tracking-normal data-closed:pointer-events-none',
          contentClassName,
        )}
      >
        {/* The content mounts only while the card is shown, and its body
            stays through the closing animation; dropping it at close left an
            empty card fading out before the next row's card. */}
        {renderContent()}
      </HoverCardContent>
    </HoverCard>
  );
}

/**
 * A chat card line, T3 Code's thread hover-card row: a 12px muted icon, then
 * what it says at 75% foreground. The main part stays whole while it fits the
 * line; `detail` follows muted and takes what room is left; `mark` never
 * gives way. The label is for screen readers, the icon stands in for it.
 */
function StatLine({
  icon,
  label,
  title,
  detail,
  mark,
  tone,
  children,
}: {
  icon: ReactNode;
  label: string;
  title?: string;
  detail?: ReactNode;
  mark?: ReactNode;
  /** A coloured row (an error, a chat waiting on you): icon and text take it. */
  tone?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn('flex min-w-0 items-center gap-2 tabular-nums', tone)} title={title}>
      <span aria-hidden className="flex size-3 shrink-0 items-center justify-center [&_svg]:size-3! [&_svg]:stroke-current">
        {icon}
      </span>
      <span className="sr-only">{label}: </span>
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className={cn('min-w-0 truncate', !tone && 'text-foreground/75', detail && 'max-w-full shrink-0')}>
          {children}
        </span>
        {detail ? <span className="min-w-0 truncate text-muted-foreground">{detail}</span> : null}
        {mark ? <span className="shrink-0 text-muted-foreground">{mark}</span> : null}
      </span>
    </div>
  );
}

function useNow(active: boolean, intervalMs = 1_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}

function formatAbsoluteDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

// ── Chat card ────────────────────────────────────────────────────────────────

export type ChatHoverSummary = Pick<
  ChatSummary,
  'model' | 'cumulative_usage' | 'context_tokens_estimate' | 'background_task_count' | 'created_at' | 'updated_at'
> & Partial<Pick<ChatSummary, 'composer_preferences'>>;

/** Where a chat's work happens, from the project lists the sidebar holds. */
type ChatProject = {
  label: string;
  /** The folder as shown: home-relative locally, the remote path over SSH. */
  folder: string;
  folderTitle: string;
  host: string | null;
  branch: string | null;
  detached: boolean;
  worktree: boolean;
  appearance: WorkspaceAppearance | null;
};

function useChatProject(workspaceId: string): ChatProject | null {
  const { data: workspaces } = useWorkspaces();
  const { data: hosts } = useRemoteHosts(true);
  return useMemo(() => chatProjectFor(workspaceId, workspaces, hosts), [hosts, workspaceId, workspaces]);
}

function chatProjectFor(
  workspaceId: string,
  workspaces: ReturnType<typeof useWorkspaces>['data'],
  hosts: ReturnType<typeof useRemoteHosts>['data'],
): ChatProject | null {
  const local = workspaces?.find((workspace) => workspace.id === workspaceId);
  if (local) {
    return {
      label: local.label,
      folder: abbreviateHomePath(local.workspace_root),
      folderTitle: local.workspace_root,
      host: null,
      branch: local.git_identity?.branch ?? null,
      detached: Boolean(local.git_identity?.detached),
      worktree: isWorkspaceGitWorktree(local),
      appearance: local.appearance ?? null,
    };
  }
  for (const host of hosts ?? []) {
    const remote = host.workspaces.find((workspace) => workspace.id === workspaceId);
    if (!remote) continue;
    return {
      label: remote.label,
      folder: remote.remoteRoot,
      folderTitle: `${host.label}:${remote.remoteRoot}`,
      host: host.label,
      branch: remote.gitIdentity?.branch ?? null,
      detached: Boolean(remote.gitIdentity?.detached),
      worktree: Boolean(remote.worktree || remote.gitIdentity?.isWorktree),
      appearance: remote.appearance ?? null,
    };
  }
  return null;
}

type ChatHoverCardBodyProps = {
  workspaceId: string;
  chatId: string;
  runtimeUrl: string | null;
  title: string;
  pinned: boolean;
  category: ChatNotificationCategory | null;
  summary?: ChatHoverSummary | null;
};

export function ChatHoverCardBody({
  workspaceId,
  chatId,
  runtimeUrl,
  title,
  pinned,
  category,
  summary,
}: ChatHoverCardBodyProps) {
  const { t } = useTranslation('sidebar');
  const { t: te } = useTranslation('errors');
  const { t: tc, i18n } = useTranslation('chat');
  const timestampCopy = useTimestampCopy();
  const project = useChatProject(workspaceId);
  const status = useStreamingStatus(workspaceId, chatId);
  const usage = useChatUsage(workspaceId, chatId);
  const background = useBackgroundTaskCounts(workspaceId, chatId);
  const { llms } = useStoreLlms(runtimeUrl);
  const working = category === 'streaming' && status.turnStartedAt !== null;
  const now = useNow(working);

  const preferences = summary?.composer_preferences;
  const modelId = summary?.model ?? preferences?.llm_id ?? null;
  const llm = useMemo(
    () => (modelId ? llms.find((candidate) => candidate.llm_id === modelId) ?? null : null),
    [llms, modelId],
  );
  const modelName = modelId ? llm?.display_name || llm?.model_name || modelId : null;
  const thinking = preferences?.thinking_level;
  const thinkingLabel = thinking
    ? i18n.exists(`chat:composer_thinking_${thinking}`) ? tc(`composer_thinking_${thinking}`) : thinking
    : null;

  const totals = usage ?? summary?.cumulative_usage ?? null;
  const totalTokens = formatTokenCount(totals?.total_tokens);
  const contextUsed = usage?.context_tokens ?? summary?.context_tokens_estimate ?? null;
  // A chat not streamed this session still knows its model's window.
  const contextWindow = usage?.context_window ?? llm?.context_length ?? null;
  const contextFraction = usage?.context_fraction
    ?? (contextUsed && contextWindow ? contextUsed / contextWindow : null);
  const contextLabel = contextUsed && contextWindow
    ? t('hover_context_value', { used: formatTokenCount(contextUsed), window: formatTokenCount(contextWindow) })
    : contextUsed
      ? t('hover_context_used_value', { used: formatTokenCount(contextUsed) })
      : contextWindow
        ? t('hover_context_window_value', { window: formatTokenCount(contextWindow) })
        : null;
  const contextShown = typeof contextFraction === 'number' && Number.isFinite(contextFraction) && contextFraction > 0;
  const branch = project?.branch ?? (project?.detached ? t('hover_branch_detached') : null);
  const backgroundTotal = Math.max(background.total, summary?.background_task_count ?? 0);
  const errorMessage = status.status === 'error'
    ? chatErrorMessage(status.error, status.errorInfo, te)
    : null;
  const statusLabel = working
    ? t('hover_working_for', { elapsed: formatWorkDuration(now - (status.turnStartedAt ?? now)) })
    : category
      ? chatNotificationLabel(t, category)
      : t('hover_idle');
  const updated = summary?.updated_at ? formatTimestamp(summary.updated_at, timestampCopy) : null;
  const created = formatAbsoluteDate(summary?.created_at);

  const busy = category !== null && category !== 'turn.completed';
  const contextPercent = contextShown ? Math.round(Math.min(1, contextFraction) * 100) : null;

  // T3 Code's thread hover card (ThreadHoverCard): the title on one 12px
  // line, then one compact row per fact. Where the chat stands shows only
  // when it is not simply idle; the row keeps its status colour.
  return (
    <div className="flex min-w-0 flex-col gap-2" data-sidebar-chat-hover={chatId}>
      <div className="flex min-w-0 items-center gap-1.5">
        <p className="min-w-0 flex-1 truncate text-xs font-medium leading-tight text-foreground" title={title}>{title}</p>
        {pinned && <Pin aria-hidden className="size-3 shrink-0 text-primary/70" />}
      </div>

      <div className="grid gap-1.5 pl-0.5 text-xs text-muted-foreground">
        {(working || busy) && (
          <StatLine
            icon={category ? <ChatAttentionIndicator category={category} decorative /> : <Clock />}
            label={t('hover_status')}
            tone={busy ? 'text-foreground' : undefined}
          >
            <span data-hover-chat-status>{statusLabel}</span>
          </StatLine>
        )}
        {errorMessage && (
          <StatLine icon={<CircleAlert />} label={t('hover_last_error')} title={errorMessage} tone="text-destructive">
            {errorMessage}
          </StatLine>
        )}
        {project && (
          <StatLine
            icon={<WorkspaceIcon appearance={project.appearance} />}
            label={t('hover_project')}
            title={project.folderTitle}
            detail={project.host ? `${project.host}:${compactPath(project.folder)}` : compactPath(project.folder)}
          >
            <span data-hover-chat-project>{project.label}</span>
          </StatLine>
        )}
        {project && branch && (
          // The worktree mark stays in view however long the branch.
          <StatLine
            icon={<GitBranch />}
            label={t('hover_branch')}
            title={branch}
            mark={project.worktree ? `· ${t('hover_worktree')}` : undefined}
          >
            {branch}
          </StatLine>
        )}
        {/* The model first: the context below is measured against its window. */}
        {modelName && (
          <StatLine icon={<Cpu />} label={t('hover_model')} detail={thinkingLabel}>
            {modelName}
          </StatLine>
        )}
        {contextLabel && (
          <StatLine
            icon={<Gauge />}
            label={t('hover_context')}
            mark={contextPercent !== null ? `${contextPercent}%` : undefined}
            tone={contextFraction !== null && contextFraction >= 0.85 ? 'text-warning' : undefined}
          >
            {contextLabel}
          </StatLine>
        )}
        {totals && totalTokens && (
          <StatLine
            icon={<Coins />}
            label={t('hover_tokens')}
            detail={t('hover_tokens_split', {
              input: formatTokenCount(totals.input_tokens) ?? '0',
              output: formatTokenCount(totals.output_tokens) ?? '0',
            })}
          >
            {t('hover_tokens_value', { total: totalTokens })}
          </StatLine>
        )}
        {backgroundTotal > 0 && (
          <StatLine icon={<SquareTerminal />} label={t('hover_background')}>
            {t('hover_background_value', { running: background.running, total: backgroundTotal })}
          </StatLine>
        )}
        {(updated || created) && (
          <StatLine
            icon={<Clock />}
            label={t('hover_updated')}
            detail={updated && created ? t('hover_created_line', { when: created }) : undefined}
          >
            {updated ? t('hover_updated_line', { when: updated }) : t('hover_created_line', { when: created })}
          </StatLine>
        )}
      </div>
    </div>
  );
}

// ── Project card ─────────────────────────────────────────────────────────────

type WorkspaceHoverCardBodyProps = {
  workspaceId: string;
  label: string;
  location: string;
  appearance?: WorkspaceAppearance | null;
  runtimeUrl: string | null;
  isRemote: boolean;
  isAvailable: boolean;
  isWorktree: boolean;
  gitIdentity?: WorkspaceGitIdentity | null;
  canLoadChats: boolean;
  pinned: boolean;
  onTogglePinned?: () => void;
  /** Opens the Project settings dialog for this project. */
  onOpenSettings?: () => void;
};

/**
 * A project row's hover card, laid out like a menu: the project (with a pin
 * toggle) and how many chats it has — any that need you called out — then
 * where its code stands (branch, uncommitted changes, repository, folder),
 * then a way into its settings.
 */
export function WorkspaceHoverCardBody({
  workspaceId,
  label,
  location,
  appearance,
  runtimeUrl,
  isRemote,
  isAvailable,
  isWorktree,
  gitIdentity,
  canLoadChats,
  pinned,
  onTogglePinned,
  onOpenSettings,
}: WorkspaceHoverCardBodyProps) {
  const { t } = useTranslation('sidebar');
  const attention = useChatAttentionItems();
  const counts = useMemo(() => countChatAttention(attention, workspaceId), [attention, workspaceId]);
  const { data: chats, isLoading: chatsLoading } = useWorkspaceChats(runtimeUrl, workspaceId, workspaceId, canLoadChats, isRemote);
  const gitEnabled = isAvailable && Boolean(runtimeUrl);
  const { data: gitStatus } = useGitResource(workspaceId, 'status', gitEnabled);
  const remote = primaryRemote(gitIdentity ?? null);

  const chatCount = chats ? chats.pinnedChats.length + chats.recentChats.length : null;
  const attentionCounts = [
    counts.needsYou > 0 && { key: 'needs', tone: 'text-warning', text: t('hover_status_needs_you', { count: counts.needsYou }) },
    counts.running > 0 && { key: 'running', tone: 'text-primary', text: t('hover_status_running', { count: counts.running }) },
    counts.unread > 0 && { key: 'unread', tone: 'text-success', text: t('hover_status_unread', { count: counts.unread }) },
  ].filter(Boolean) as Array<{ key: string; tone: string; text: string }>;

  return (
    <div className="flex flex-col text-sm" data-sidebar-workspace-hover={workspaceId}>
      <div className="flex h-8 min-w-0 items-center gap-2.5 pl-2 pr-1">
        <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          <WorkspaceIcon appearance={appearance} className="size-4!" muted={!isAvailable} />
        </span>
        <span className="min-w-0 flex-1 truncate font-medium text-popover-foreground">{label}</span>
        {!isAvailable && (
          <span className="shrink-0 text-xs text-warning">{t('hover_project_offline')}</span>
        )}
        {onTogglePinned && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(
              'size-6 shrink-0 text-muted-foreground hover:text-foreground',
              pinned && 'text-primary hover:text-primary',
            )}
            aria-label={pinned ? t('unpin_workspace') : t('pin_workspace')}
            aria-pressed={pinned}
            title={pinned ? t('unpin_workspace') : t('pin_workspace')}
            onClick={onTogglePinned}
            data-hover-project-pin
          >
            <Pin aria-hidden className={cn('size-3.5', pinned && 'fill-current')} />
          </Button>
        )}
      </div>
      {chatCount !== null ? (
        <HoverRow
          icon={<MessageCircle />}
          trailing={attentionCounts.map((item) => (
            <span key={item.key} className={item.tone}>{item.text}</span>
          ))}
        >
          {chats?.hasMore
            ? t('hover_chat_count_more', { count: chatCount })
            : t('hover_chat_count', { count: chatCount })}
        </HoverRow>
      ) : chatsLoading ? (
        // Holds the row's place, so the card does not grow once the count lands.
        <HoverRow icon={<MessageCircle />}>
          <span className="text-muted-foreground">{t('hover_chats_loading')}</span>
        </HoverRow>
      ) : null}

      <HoverSeparator />
      <GitRows
        status={gitStatus}
        identity={gitIdentity ?? null}
        loading={gitEnabled && gitStatus === undefined}
      />
      {remote && (
        <HoverRow icon={<FolderGit2 />} title={remote.url}>{remote.projectPath}</HoverRow>
      )}
      <HoverRow
        icon={isWorktree ? <SplitIcon size="1em" className="rotate-90" /> : isRemote ? <Server /> : <Folder />}
        title={location}
      >
        {abbreviateHomePath(location)}
      </HoverRow>

      {onOpenSettings && (
        <>
          <HoverSeparator />
          <button
            type="button"
            onClick={onOpenSettings}
            className="flex h-8 w-full min-w-0 items-center gap-2.5 rounded-sm px-2 text-left text-popover-foreground outline-hidden transition-colors hover:bg-hover hover:text-foreground focus-visible:bg-accent focus-visible:text-accent-foreground"
            data-hover-project-settings
          >
            <Settings aria-hidden className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{t('edit_workspace')}</span>
          </button>
        </>
      )}
    </div>
  );
}

export function HoverRow({
  icon,
  title,
  trailing,
  children,
}: {
  icon: ReactNode;
  title?: string;
  trailing?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="flex h-8 min-w-0 items-center gap-2.5 px-2" title={title}>
      <span aria-hidden className="flex size-4 shrink-0 items-center justify-center text-muted-foreground [&>svg]:size-4">
        {icon}
      </span>
      <span className="min-w-0 flex-1 truncate text-popover-foreground">{children}</span>
      {trailing ? (
        <span className="flex shrink-0 items-center gap-2 text-xs tabular-nums">{trailing}</span>
      ) : null}
    </div>
  );
}

export function HoverSeparator() {
  return <div role="separator" className="-mx-1 my-1 h-px bg-border" />;
}

/** The remote the branch tracks, else origin, else the first one. */
function primaryRemote(identity: WorkspaceGitIdentity | null): WorkspaceGitRemote | null {
  const remotes = identity?.remotes ?? [];
  return remotes.find((remote) => remote.name === identity?.upstream?.remote)
    ?? remotes.find((remote) => remote.name === 'origin')
    ?? remotes[0]
    ?? null;
}

/**
 * The branch (with ahead/behind) and its uncommitted changes — "4 files
 * changed +12 −3", or none. Nothing for a folder that isn't a repository.
 */
export function GitRows({
  status,
  identity,
  loading,
}: {
  status: GitStatus | undefined;
  identity: WorkspaceGitIdentity | null;
  loading: boolean;
}) {
  const { t } = useTranslation('sidebar');
  const isRepo = status ? status.is_repo : Boolean(identity?.branch || identity?.detached);
  if (!isRepo) return null;
  const branch = status?.is_repo ? status.branch : identity?.branch ?? null;
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const changedFiles = status?.is_repo ? status.files.length : null;
  const additions = status?.diffStats?.additions ?? 0;
  const deletions = status?.diffStats?.deletions ?? 0;
  return (
    <>
      <HoverRow
        icon={<GitBranch />}
        title={branch ?? undefined}
        trailing={ahead > 0 || behind > 0 ? (
          <span className="flex items-center gap-1.5 text-muted-foreground" data-hover-git-sync>
            {ahead > 0 && <span className="inline-flex items-center"><ArrowUp aria-hidden className="size-3" />{ahead}</span>}
            {behind > 0 && <span className="inline-flex items-center"><ArrowDown aria-hidden className="size-3" />{behind}</span>}
          </span>
        ) : null}
      >
        <span data-hover-git-branch>{branch ?? t('hover_branch_detached')}</span>
      </HoverRow>
      {changedFiles === null ? (
        loading ? (
          <HoverRow icon={<FileDiff />}>
            <span className="text-muted-foreground">{t('hover_changes_loading')}</span>
          </HoverRow>
        ) : null
      ) : (
        <HoverRow
          icon={<FileDiff />}
          trailing={changedFiles > 0 && (additions > 0 || deletions > 0) ? (
            <span className="flex items-center gap-1.5 font-mono">
              {additions > 0 && <span className="text-success-foreground">+{additions}</span>}
              {deletions > 0 && <span className="text-destructive-foreground">−{deletions}</span>}
            </span>
          ) : null}
        >
          <span className={cn(changedFiles === 0 && 'text-muted-foreground')} data-hover-git-changes={changedFiles}>
            {changedFiles === 0 ? t('hover_changes_clean') : t('hover_changes_value', { count: changedFiles })}
          </span>
        </HoverRow>
      )}
    </>
  );
}

export { CHAT_HOVER_OPEN_DELAY_MS, WORKSPACE_HOVER_OPEN_DELAY_MS };
