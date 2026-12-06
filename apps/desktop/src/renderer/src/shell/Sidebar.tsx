import { useRemoteHosts } from '@/features/workspace/hooks/use-remote-hosts';
/**
 * Sidebar — floating shadcn-style workspace + chat navigator.
 *
 * Header: back/forward + workspace switcher.
 * Content: primary nav · workspaces (each expandable with chats) · remote hosts.
 * Footer: account · Space switcher · create menu, on one row.
 *
 * Uses shadcn SidebarMenu primitives for
 * consistent spacing, hover/active states, and offcanvas collapse behavior.
 */

import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAutoAnimate } from '@formkit/auto-animate/react';
import { useTranslation } from 'react-i18next';
import { useRouter } from '@tanstack/react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Archive,
  ArrowDown,
  ArrowDownAZ,
  ArrowLeft,
  ArrowRight,
  ArrowRightLeft,
  Store,
  Bot,
  CalendarPlus,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDown,
  ChevronsUp,
  Clock,
  Columns2,
  Ellipsis,
  FileText,
  FolderPlus,
  FolderTree,
  GitFork,
  Shapes,
  GitPullRequestArrow,
  List,
  ListFilter,
  Loader2,
  Maximize,
  MessageCircle,
  TriangleAlert,
  Pencil,
  Pin,
  Plus,
  PlusCircle,
  Search,
  Settings,
  Trash2,
  Undo2,
  Unplug,
  UserRound,
  Eye,
  Moon,
  CalendarClock,
  CodeIcon,
  SplitIcon,
} from 'lucide-react';
import { MdOutlineSchedule } from 'react-icons/md';

/**
 * The scheduled-task glyph.
 *
 * The sidebar sizes and weights its icons with
 * `[data-sidebar="menu-button"] svg { stroke-width: 1.8 }`, which is right for
 * lucide — those are stroked outlines drawn with `fill: none`. This icon is
 * filled artwork, so the same rule paints a 1.8 stroke on top of the fill and
 * closes the clock's ring into a solid block. The stroke is cleared inline
 * because that selector outranks a utility class.
 */
function ScheduleIcon({ className }: { className?: string }) {
  return <MdOutlineSchedule className={className} style={{ strokeWidth: 0 }} aria-hidden />;
}
import { Button } from '@/ui/button';
import {
  ActionContextMenu,
  ActionDropdownMenu,
  type ActionMenuEntry,
} from '@/ui/action-menu';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { Input } from '@/ui/input';
import { Avatar, AvatarFallback, AvatarImage } from '@/ui/avatar';
import { Skeleton } from '@/ui/skeleton';
import { SidebarChatRowSkeleton } from '@/ui/skeletons';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import {
  Sidebar as SidebarRoot,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarRail,
  SidebarTrigger,
} from '@/ui/sidebar';
import { cn } from '@/lib/utils';
import { useActiveChatStore } from '@/state/active-chat-store';
import { parseScheduledChatTitle } from '@/shell/scheduled-chat-groups';
import { useRuntimeUrl } from '@/providers/host-state-provider';
import { useScheduledTasks } from '@/features/scheduled-tasks/use-scheduled-tasks';
import { attentionReason } from '@/features/scheduled-tasks/lib/task-groups';
import { useSidebarUiStore } from '@/state/sidebar-ui-store';
import type { SidebarProjectGrouping, SidebarWorkspaceSortMode } from '@/state/sidebar-ui-store';
import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import {
  useCrossProjectChats,
  useWorkspaceChats,
  type CrossProjectChatSource,
} from '@/features/workspace/hooks/use-workspace-chats';
import { WorkspaceSettingsDialog } from '@/features/workspace/components/WorkspaceSettingsDialog';
import { WorkspaceIcon } from '@/features/workspace/components/WorkspaceIcon';
import { useStableCallback } from '@/hooks/use-stable-callback';
import { FEEDBACK_URL } from '@shared/app-menu';
import { ShortcutKeys } from '@/features/settings/components/ShortcutKeys';
import { Kbd } from '@/ui/kbd';
import { formatBinding, useShortcuts } from '@/features/settings/lib/shortcuts-store';
import type { WorkspaceAppearance, WorkspaceEditPatch } from '@shared/workspace-appearance';
import {
  normalizeWorktreeDialogText,
  settleWorktreePostCommitEffects,
  worktreeBranchNameAfterWorkspaceNameChange,
  worktreeBranchNameFromWorkspaceName,
  mainProjectName,
  suggestWorktreeName,
} from '@/features/workspace/lib/worktree-dialog';
import { safeWorktreePathSegment } from '@shared/worktree-path';
import { knownWorkspaceLabels } from '@/features/workspace/lib/worktree-naming';
import type {
  DeleteLocalWorkspaceRequest,
  DeleteLocalWorkspaceResult,
} from '@shared/workspace-types';
import { clearGitWorkspace, invalidateGitWorkspace } from '@/features/git/state/git-queries';
import { queryKeys } from '@/lib/query-keys';
import { resolveWorkspaceRuntimeUrl } from '@/lib/workspace-runtime-url';
import { messageFromElectronError } from '@/lib/localize-electron-error';
import { getElectronAPI } from '@/lib/rpc';
import type { RemoteHostWithStatus, RemoteWorkspaceWithStatus } from '@/lib/rpc';
import { openConnectionLogInFilesPane } from '@/chat-dock/dock-actions';
import { notify } from '@/features/notifications/notification-toast';
import { SidebarUpdateMenuItem, useSidebarUpdater } from '@/features/updates/SidebarUpdateStatus';
import { ChatModeSwitch } from '@/features/chat-mode/components/ChatModeSwitch';
import { CoordinatorIcon } from '@/features/manager/coordinator-icon';
import { SpaceSwitcher } from '@/features/spaces/components/SpaceSwitcher';
import { useSpaceTransition } from '@/features/spaces/use-space-transition';
import { useSpaceActionOwner } from '@/features/spaces/use-space-action-owner';
import { useActiveSpace } from '@/providers/space-provider';
import { defaultsManager, useDefaults } from '@/features/settings/lib/defaults-store';
import type { DesktopChatMode } from '@/state/preferences-store';
import { shouldUseCustomTitleBar } from './custom-title-bar';
import {
  groupIntoShelves,
  inboxShelfFor,
  isChatDone,
  shouldHighlightChatRow,
  showsFullScreenMark,
  type InboxShelf,
} from './sidebar-chat-state';
import { useChatMrNumber } from '@/features/mr-hub/hooks/use-chat-mr-number';
import { SidebarChatMrBadge } from './SidebarChatMrBadge';
import {
  chatSnoozeKey,
  isSnoozed,
  snoozeEnd,
  useActiveChatSnoozes,
  useChatSnoozeStore,
} from '@/state/chat-snooze-store';
import { jumpHintLabel, useSidebarJumpKeys } from './sidebar-jump-keys';
import { ChatAttentionIndicator } from '@/features/notifications/components/ChatAttentionIndicator';
import type { TFunction } from 'i18next';
import { useChatInboxFlags, useChatNotificationCategory } from '@/features/chat/hooks/use-chat-attention';
import { useAttentionChatPrefetch } from '@/features/chat/hooks/use-chat-prefetch';
import type { ChatNotificationCategory } from '@/features/notifications/notification-ui-state';
import { useHandoff } from '@/features/handoff/HandoffProvider';
import {
  ChatHoverCardBody,
  SidebarRowHoverCard,
  WorkspaceHoverCardBody,
  WORKSPACE_HOVER_OPEN_DELAY_MS,
  type ChatHoverSummary,
} from './SidebarHoverCards';
import {
  groupAndSortWorkspacesForSidebar,
  groupProjectsByRepository,
  isExplorationWorkspace,
  isWorkspaceGitWorktree,
  sortChatsForSidebar,
  sortRemoteWorkspacesForSidebar,
  repositoryGroupTitle,
  sortWorkspacesForSidebar,
  type SidebarRepositoryFacts,
  type SidebarWorkspaceSummary,
} from './sidebar-workspace-order';
import { writeChatDragPayload } from '@/features/chat/scratchpad/drag-and-drop';
import { settle } from '@/lib/settle';

/**
 * The small actions that appear on a sidebar row's hover ("+", "…"). Their
 * hover stays in the sidebar's palette — the app accent would paint a
 * coloured square over the row's own highlight.
 */
const SIDEBAR_ROW_ACTION_CLASS = 'h-5 w-5 text-sidebar-muted-foreground hover:bg-hover hover:text-sidebar-foreground';
/**
 * Room for a project row's "+" and "…" (two 20px buttons, 4px from the edge),
 * so its name and worktree mark end before them. Important because the menu
 * button's own `pr-8` for rows with actions is the more specific rule.
 */
const SIDEBAR_WORKSPACE_ROW_ACTIONS_GUTTER = 'pr-12!';
function localProjectFacts(project: SidebarWorkspaceSummary): SidebarRepositoryFacts {
  return { id: project.id, worktree: project.worktree, identity: project.git_identity };
}

function remoteProjectFacts(project: RemoteHostWithStatus['workspaces'][number]): SidebarRepositoryFacts {
  return { id: project.id, worktree: project.worktree, identity: project.gitIdentity };
}
/** A row's shortcut, shown while the row is hovered or focused. */
const SIDEBAR_ROW_SHORTCUT_CLASS = 'ml-auto opacity-0 group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 group-data-[collapsible=icon]:hidden';
const SIDEBAR_ROW_SHORTCUT_KEY_CLASS = 'h-4 min-w-4 bg-hover px-1 text-2xs font-normal text-sidebar-muted-foreground';

/**
 * The project hover card is a menu-style list sized to what it says, within
 * limits: short projects get a compact card, long paths truncate at the cap.
 */
const WORKSPACE_HOVER_CARD_CLASS = 'w-max min-w-56 max-w-72 p-1';


function warnAfterCommittedWorktreeMutation(
  action: 'creation' | 'removal',
  label: string,
  error: unknown,
): void {
  console.warn(`[worktrees] ${label} failed after successful ${action}`, error);
}

/**
 * "quality-report-dashboard" → "QR", "ai_engineer" → "AE", "Foo" → "FO".
 * Used for the icon-collapsed sidebar where workspace folder rows shrink
 * to a 2-letter badge instead of a generic folder glyph.
 */
function workspaceInitials(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return '·';
  const parts = trimmed.split(/[\s_\-./]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
  }
  // Single token: take first two characters.
  return trimmed.slice(0, 2).toUpperCase();
}

function userInitials(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) return '?';
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

type RelativeTimeCopy = {
  now: string;
  minutes: (count: number) => string;
  hours: (count: number) => string;
  days: (count: number) => string;
  weeks: (count: number) => string;
};

/** Compact, localized age for chat rows ("now", "5m", "3d"). */
function relativeTime(dateStr: string | null | undefined, copy: RelativeTimeCopy): string {
  if (!dateStr) return '';
  const diff = Date.now() - new Date(dateStr).getTime();
  if (!Number.isFinite(diff)) return '';
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return copy.now;
  if (mins < 60) return copy.minutes(mins);
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return copy.hours(hrs);
  const days = Math.floor(hrs / 24);
  if (days < 7) return copy.days(days);
  return copy.weeks(Math.floor(days / 7));
}

function useSidebarRelativeTimeCopy(): RelativeTimeCopy {
  const { t } = useTranslation('sidebar');
  return useMemo(() => ({
    now: t('now'),
    minutes: (count: number) => t('minutes_ago', { count }),
    hours: (count: number) => t('hours_ago', { count }),
    days: (count: number) => t('days_ago', { count }),
    weeks: (count: number) => t('weeks_ago', { count }),
  }), [t]);
}

function SidebarSectionMenuItem({
  active,
  children,
  icon,
  onClick,
}: {
  active: boolean;
  children: ReactNode;
  icon: ReactNode;
  onClick: () => void;
}) {
  return (
    <DropdownMenuItem onClick={onClick}>
      {icon}
      <span>{children}</span>
      {active && <Check className="ml-auto h-3.5 w-3.5" />}
    </DropdownMenuItem>
  );
}

function SidebarWorkspaceSection({
  title,
  isCollapsed,
  canMoveDown = false,
  areWorkspaceRowsCollapsed,
  onToggleCollapsed,
  onToggleWorkspaceRows,
  onMoveDown,
  canToggleWorkspaceRows,
  dataRepository = false,
  children,
}: {
  title: string;
  isCollapsed: boolean;
  canMoveDown?: boolean;
  areWorkspaceRowsCollapsed: boolean;
  onToggleCollapsed: () => void;
  onToggleWorkspaceRows: () => void;
  /** Sections the user orders get a Move down option; repositories follow the sort. */
  onMoveDown?: () => void;
  canToggleWorkspaceRows: boolean;
  /** A repository's projects, rather than a kind of project. */
  dataRepository?: boolean;
  children: ReactNode;
}) {
  const { t } = useSidebarTranslation();
  const workspaceRowsLabel = t(
    areWorkspaceRowsCollapsed ? 'expand_workspace_rows' : 'collapse_workspace_rows',
    { title },
  );

  return (
    <SidebarGroup className="py-1" data-sidebar-repository={dataRepository || undefined}>
      <SidebarGroupLabel className="group/section-label h-6 gap-1 px-2 pr-1 text-xs! font-normal uppercase tracking-wider text-sidebar-muted-foreground">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center border-0 bg-transparent p-0 text-left text-inherit"
          onClick={onToggleCollapsed}
          aria-expanded={!isCollapsed}
          title={t(isCollapsed ? 'expand_section' : 'collapse_section', { title })}
        >
          <span className="truncate">{title}</span>
          {isCollapsed ? (
            <ChevronRight className="ml-1 h-3.5 w-3.5 shrink-0" />
          ) : (
            <ChevronDown className="ml-1 h-3.5 w-3.5 shrink-0" />
          )}
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-focus-within/section-label:opacity-100 group-hover/section-label:opacity-100 group-data-[collapsible=icon]:hidden">
          {canToggleWorkspaceRows && (
            <Button
              variant="ghost"
              size="icon"
              className="h-5 w-5 text-sidebar-muted-foreground hover:text-sidebar-foreground"
              onClick={onToggleWorkspaceRows}
              aria-label={workspaceRowsLabel}
              title={workspaceRowsLabel}
            >
              {areWorkspaceRowsCollapsed ? (
                <ChevronsDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronsUp className="h-3.5 w-3.5" />
              )}
            </Button>
          )}
          {onMoveDown && (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-5 w-5 text-sidebar-muted-foreground hover:text-sidebar-foreground"
                    aria-label={t('section_options', { title })}
                    title={t('section_options', { title })}
                  />
                }
              >
                <Ellipsis className="h-3.5 w-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent side="right" align="start" className="w-52">
                <DropdownMenuItem disabled={!canMoveDown} onClick={onMoveDown}>
                  <ArrowDown className="mr-2 h-3.5 w-3.5" />
                  {t('move_down')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </SidebarGroupLabel>
      {!isCollapsed && <SidebarGroupContent>{children}</SidebarGroupContent>}
    </SidebarGroup>
  );
}

/**
 * The Projects section's heading, its view menu and a "+" that adds a project.
 * The menu shows chats grouped under their project (the sections below, as
 * they have always been) or as one flat list across every project, and the
 * sort — which orders projects while grouped and chats while flat.
 */
function SidebarProjectsHeader({
  grouping,
  sortMode,
  onGroupingChange,
  onSortModeChange,
  onAddProject,
  addProjectDisabled,
  anyProjectExpanded,
  onToggleProjectsExpanded,
}: {
  grouping: SidebarProjectGrouping;
  sortMode: SidebarWorkspaceSortMode;
  onGroupingChange: (grouping: SidebarProjectGrouping) => void;
  onSortModeChange: (mode: SidebarWorkspaceSortMode) => void;
  onAddProject?: () => void;
  addProjectDisabled: boolean;
  /** Whether any listed project is open; null when there are none to fold. */
  anyProjectExpanded: boolean | null;
  onToggleProjectsExpanded: () => void;
}) {
  const { t } = useSidebarTranslation();
  const labelClass = 'px-2 py-1 text-xs font-normal uppercase tracking-wider text-muted-foreground';
  const iconButtonClass = 'h-5 w-5 text-sidebar-muted-foreground hover:text-sidebar-foreground';
  return (
    <div className="mt-3 flex h-7 shrink-0 items-center gap-1 pl-4 pr-3 pt-1 group-data-[collapsible=icon]:hidden">
      <span className="min-w-0 flex-1 truncate text-xs font-medium text-sidebar-foreground/80">
        {/* The inbox lists chats across projects; grouped, it lists projects;
            by task it lists scheduled runs and nothing else, so it says so. */}
        {grouping === 'none' ? t('inbox_heading')
          : grouping === 'scheduled' ? t('group_by_scheduled')
            : t('projects')}
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              className={iconButtonClass}
              aria-label={t('projects_options')}
              title={t('projects_options')}
            />
          }
        >
          <ListFilter className="h-3.5 w-3.5" />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" className="w-52">
          <DropdownMenuLabel className={labelClass}>{t('group_by')}</DropdownMenuLabel>
          <SidebarSectionMenuItem
            active={grouping === 'project'}
            icon={<FolderTree className="mr-2 h-3.5 w-3.5" />}
            onClick={() => onGroupingChange('project')}
          >
            {t('group_by_project')}
          </SidebarSectionMenuItem>
          <SidebarSectionMenuItem
            active={grouping === 'none'}
            icon={<List className="mr-2 h-3.5 w-3.5" />}
            onClick={() => onGroupingChange('none')}
          >
            {t('group_by_none')}
          </SidebarSectionMenuItem>
          {/* Scheduled runs only, folded under the task that made them. A
              grouping that also drops every other chat, which is why the
              section heading changes with it. */}
          <SidebarSectionMenuItem
            active={grouping === 'scheduled'}
            icon={<ScheduleIcon className="mr-2 h-3.5 w-3.5" />}
            onClick={() => onGroupingChange('scheduled')}
          >
            {t('group_by_scheduled')}
          </SidebarSectionMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className={labelClass}>
            {t(grouping === 'project' ? 'sort_projects_by' : 'sort_chats_by')}
          </DropdownMenuLabel>
          <SidebarSectionMenuItem
            active={sortMode === 'recent'}
            icon={<Clock className="mr-2 h-3.5 w-3.5" />}
            onClick={() => onSortModeChange('recent')}
          >
            {t('sort_recent_activity')}
          </SidebarSectionMenuItem>
          <SidebarSectionMenuItem
            active={sortMode === 'created'}
            icon={<CalendarPlus className="mr-2 h-3.5 w-3.5" />}
            onClick={() => onSortModeChange('created')}
          >
            {t('sort_created_date')}
          </SidebarSectionMenuItem>
          <SidebarSectionMenuItem
            active={sortMode === 'name'}
            icon={<ArrowDownAZ className="mr-2 h-3.5 w-3.5" />}
            onClick={() => onSortModeChange('name')}
          >
            {t('sort_name')}
          </SidebarSectionMenuItem>
          {grouping === 'project' && anyProjectExpanded !== null && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={onToggleProjectsExpanded}>
                {anyProjectExpanded
                  ? <ChevronsUp className="mr-2 h-3.5 w-3.5" />
                  : <ChevronsDown className="mr-2 h-3.5 w-3.5" />}
                <span>{t(anyProjectExpanded ? 'collapse_all_projects' : 'expand_all_projects')}</span>
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {onAddProject && (
        <Button
          variant="ghost"
          size="icon"
          className={iconButtonClass}
          aria-label={t('add_workspace')}
          title={t('add_workspace_tooltip')}
          disabled={addProjectDisabled}
          onClick={onAddProject}
          data-sidebar-add-project
        >
          <Plus className="h-3.5 w-3.5" />
        </Button>
      )}
    </div>
  );
}

type SidebarSection = {
  id: string;
  title: string;
  defaultOrder: number;
  workspaceIds: string[];
  content: ReactNode;
};

export type SidebarProps = {
  chatModeEnabled?: boolean;
  runtimeUrl: string | null;
  workspaceRuntimeUrls: Record<string, string | null>;
  isAuthenticated: boolean;
  /**
   * Whether chats are on screen, so their rows may light: a chat route, or
   * the new chat page, whose full-screen workbench shows chats as tabs.
   */
  isChatRoute?: boolean;
  onSelectFolder: (path: string) => void;
  onAddWorkspace?: () => void;
  onOpenSearch?: () => void;
  onNewChat: () => void;
  onNewChatInWorkspace: (workspaceId: string) => void;
  onOpenChat: (workspaceId: string, chatId: string) => void;
  onOpenChatInSplit?: (workspaceId: string, chatId: string) => void;
  onRenameChat: (workspaceId: string, chatId: string, title: string) => void;
  onPinChat: (workspaceId: string, chatId: string, pinned: boolean) => void;
  /** Marks a chat done in the inbox, or moves it back. */
  onSetChatDone?: (workspaceId: string, chatId: string, done: boolean) => void;
  onArchiveChat: (workspaceId: string, chatId: string) => void;
  onForkChat?: (workspaceId: string, chatId: string) => void;
  onEditWorkspace: (workspaceId: string, patch: WorkspaceEditPatch) => Promise<void>;
  onDeleteWorkspace: (
    workspaceId: string,
    request?: DeleteLocalWorkspaceRequest,
  ) => Promise<DeleteLocalWorkspaceResult>;
  userName?: string | null;
  userEmail?: string | null;
  userAvatarUrl?: string | null;
  runtimeStatus?: string;
  onOpenProfile?: () => void;
  onOpenFeedback?: () => void;
  onOpenSettings?: () => void;
  onOpenArtifacts?: () => void;
  onOpenMarketplace?: () => void;
  onOpenBots?: () => void;
  onOpenManager?: () => void;
  onOpenMrHub?: () => void;
  onOpenScheduledTasks?: () => void;
  sshAvailable?: boolean;
  isFullScreen?: boolean;
};

function useSidebarTranslation() {
  const common = useTranslation('common');
  const errors = useTranslation('errors');
  const sidebar = useTranslation('sidebar');
  return { t: sidebar.t, tc: common.t, te: errors.t };
}

export function Sidebar({
  chatModeEnabled = false,
  runtimeUrl,
  workspaceRuntimeUrls,
  isAuthenticated,
  isChatRoute = false,
  onSelectFolder,
  onAddWorkspace,
  onOpenSearch,
  onNewChat,
  onNewChatInWorkspace,
  onOpenChat,
  onOpenChatInSplit,
  onRenameChat,
  onPinChat,
  onSetChatDone,
  onArchiveChat,
  onForkChat,
  onEditWorkspace,
  onDeleteWorkspace,
  userName,
  userEmail,
  userAvatarUrl,
  onOpenProfile,
  onOpenFeedback,
  onOpenSettings,
  onOpenArtifacts,
  onOpenMarketplace,
  onOpenBots,
  onOpenManager,
  onOpenMrHub,
  onOpenScheduledTasks,
  sshAvailable = false,
  isFullScreen = false,
}: SidebarProps) {
  const { t } = useSidebarTranslation();
  const router = useRouter();
  const openFeedback = onOpenFeedback ?? (() => { void getElectronAPI().openExternalUrl(FEEDBACK_URL); });
  const queryClient = useQueryClient();
  const customTitleBar = shouldUseCustomTitleBar();
  const shortcuts = useShortcuts();
  const showTrafficLightSpacer =
    getElectronAPI().platform === 'darwin' && !customTitleBar && !isFullScreen;
  const [historyState, setHistoryState] = useState({ canGoBack: false, canGoForward: false });
  // Active selection + open-pane state come from the dock, not the URL.
  // The sidebar highlights every chat that has an open pane (multi-chat
  // dock view), not just the focused one.
  const activeWorkspaceId = useActiveChatStore((s) => s.workspaceId);
  const shownChatKeys = useActiveChatStore((s) => s.shownChatKeys);
  const expandedWorkspaceIds = useSidebarUiStore((s) => s.expandedWorkspaceIds);
  const toggleWorkspaceExpanded = useSidebarUiStore((s) => s.toggleWorkspaceExpanded);
  const expandWorkspace = useSidebarUiStore((s) => s.expandWorkspace);
  const expandWorkspaces = useSidebarUiStore((s) => s.expandWorkspaces);
  const collapsedSectionIds = useSidebarUiStore((s) => s.collapsedSectionIds);
  const toggleSectionCollapsed = useSidebarUiStore((s) => s.toggleSectionCollapsed);
  const workspaceSectionOrder = useSidebarUiStore((s) => s.workspaceSectionOrder);
  const setWorkspaceSectionOrder = useSidebarUiStore((s) => s.setWorkspaceSectionOrder);
  const projectGrouping = useSidebarUiStore((s) => s.projectGrouping);
  const setProjectGrouping = useSidebarUiStore((s) => s.setProjectGrouping);
  const projectSortMode = useSidebarUiStore((s) => s.projectSortMode);
  const setProjectSortMode = useSidebarUiStore((s) => s.setProjectSortMode);
  const collapseWorkspaces = useSidebarUiStore((s) => s.collapseWorkspaces);
  const pinnedWorkspaceIds = useSidebarUiStore((s) => s.pinnedWorkspaceIds);
  const toggleWorkspacePinned = useSidebarUiStore((s) => s.toggleWorkspacePinned);
  const defaults = useDefaults();
  const { activeSpace, spaces, isReady: spacesReady, isLoading: spacesLoading } = useActiveSpace();
  const spaceTransitionRef = useSpaceTransition(activeSpace.id, spaces.map((space) => space.id));
  const expanded = useMemo(() => new Set(expandedWorkspaceIds), [expandedWorkspaceIds]);
  const collapsedSections = useMemo(() => new Set(collapsedSectionIds), [collapsedSectionIds]);
  const pinnedWorkspaceSet = useMemo(() => new Set(pinnedWorkspaceIds), [pinnedWorkspaceIds]);
  useEffect(() => {
    const update = () => {
      const h = router.history;
      const loc = h.location;
      const index = (loc.state as { __TSR_index?: number } | null | undefined)?.__TSR_index ?? 0;
      const length = h.length ?? 1;
      setHistoryState({ canGoBack: index > 0, canGoForward: index < length - 1 });
    };
    update();
    return router.history.subscribe(update);
  }, [router.history]);

  const toggleExpand = useCallback((id: string) => {
    toggleWorkspaceExpanded(id);
  }, [toggleWorkspaceExpanded]);

  const handleChatModeChange = useCallback((next: DesktopChatMode) => {
    if (next === 'chat' && !chatModeEnabled) return;
    if (next === defaults.chatMode) return;
    defaultsManager.patch({ chatMode: next });
    onNewChat();
  }, [chatModeEnabled, defaults.chatMode, onNewChat]);

  // Auto-expand the active workspace on change so the focused chat remains
  // visible in the workspace tree.
  useEffect(() => {
    if (!activeWorkspaceId) return;
    expandWorkspace(activeWorkspaceId);
  }, [activeWorkspaceId, expandWorkspace]);

  const { data: rawWorkspaces = [], isLoading: workspacesLoading } = useWorkspaces();
  // Classify first, then order each section by the Projects sort. This keeps
  // the sort from influencing section membership or order.
  const {
    noProjectWorkspaces,
    pinnedWorkspaces,
    explorationWorkspaces,
    mrHubLocalWorkspaces,
    localWorkspaces,
  } = useMemo(
    () => groupAndSortWorkspacesForSidebar(
      rawWorkspaces,
      {
        pinned: projectSortMode,
        exploration: projectSortMode,
        mrHubLocal: projectSortMode,
        local: projectSortMode,
      },
      pinnedWorkspaceSet,
    ),
    [pinnedWorkspaceSet, projectSortMode, rawWorkspaces],
  );

  const { data: remoteHosts = [], isPending: remoteHostsPending, isFetching: remoteHostsFetching } = useRemoteHosts(sshAvailable);

  // Ungrouped chats belong only to the active machine.
  const flatChats = useMemo(() => {
    const labels = new Map<string, string>();
    const branches = new Map<string, string>();
    const appearances = new Map<string, WorkspaceAppearance>();
    if (!spacesReady || !activeSpace.connected || !activeSpace.runtimeUrl) return { sources: [], labels, branches, appearances };
    // Each project's name and icon, and its branch, for the inbox rows.
    const addProject = (
      id: string,
      label: string,
      branch: string | null | undefined,
      appearance: WorkspaceAppearance | null | undefined,
    ) => {
      if (!activeSpace.workspaceIds.includes(id)) return;
      labels.set(id, label);
      if (branch) branches.set(id, branch);
      if (appearance) appearances.set(id, appearance);
    };
    if (activeSpace.kind === 'local') {
      for (const workspace of rawWorkspaces) {
        addProject(workspace.id, workspace.label, workspace.git_identity?.branch, workspace.appearance);
      }
    } else {
      for (const workspace of remoteHosts.find(host => host.id === activeSpace.hostId)?.workspaces ?? []) {
        addProject(workspace.id, workspace.label, workspace.gitIdentity?.branch, workspace.appearance);
      }
    }
    const source: CrossProjectChatSource = {
      runtimeUrl: activeSpace.runtimeUrl,
      workspaceIds: [...labels.keys()].sort(),
      isRemote: activeSpace.kind === 'ssh',
    };
    return { sources: [source], labels, branches, appearances };
  }, [activeSpace, spacesReady, rawWorkspaces, remoteHosts]);
  const renderWorkspaceRows = (items: SidebarWorkspaceSummary[]) => (
    <SidebarMenu>
      {items.map((ws) => (
        <WorkspaceRow
          key={ws.id}
          workspace={ws}
          isExpanded={expanded.has(ws.id)}
          isPinned={pinnedWorkspaceSet.has(ws.id)}
          onToggleExpand={toggleExpand}
          onTogglePinned={toggleWorkspacePinned}
          shownChatKeys={shownChatKeys}
          isChatRoute={isChatRoute}
          runtimeUrl={resolveWorkspaceRuntimeUrl({
            workspaceId: ws.id,
            appRuntimeUrl: runtimeUrl,
            workspaceRuntimeUrls,
          })}
          onOpenChat={onOpenChat}
          onOpenChatInSplit={onOpenChatInSplit}
          onNewChatInWorkspace={onNewChatInWorkspace}
          onRenameChat={onRenameChat}
          onPinChat={onPinChat}
          onArchiveChat={onArchiveChat}
          onForkChat={onForkChat}
          onEditWorkspace={onEditWorkspace}
          onDeleteWorkspace={onDeleteWorkspace}
          onSelectFolder={onSelectFolder}
          isAuthenticated={isAuthenticated}
        />
      ))}
    </SidebarMenu>
  );

  const showLocalSpace = spacesReady && activeSpace.kind === 'local';
  const visibleRemoteHosts = useMemo(() => spacesReady && activeSpace.kind === 'ssh'
    ? remoteHosts.filter((host) => host.id === activeSpace.hostId)
    : [], [spacesReady, activeSpace.kind, activeSpace.hostId, remoteHosts]);
  const remoteProjectIds = useMemo(() => new Set(visibleRemoteHosts.flatMap(host => host.workspaces.map(project => project.id))), [visibleRemoteHosts]);
  const remoteProjectsLoading = spacesReady && sshAvailable && activeSpace.kind === 'ssh'
    && (remoteHostsPending || (remoteHostsFetching && (!visibleRemoteHosts.length
      || activeSpace.workspaceIds.some(id => !remoteProjectIds.has(id)))));

  // The active Space's projects, by repository: a project with no worktrees
  // sits straight under the Projects header; a repository with worktrees gets
  // a section of its own, main checkout first. Pinned ones come first.
  const isPinnedProject = useCallback((project: { id: string }) => pinnedWorkspaceSet.has(project.id), [pinnedWorkspaceSet]);
  const localProjectGroups = useMemo(() => groupProjectsByRepository(
    sortWorkspacesForSidebar([...pinnedWorkspaces, ...localWorkspaces], projectSortMode),
    projectSortMode,
    localProjectFacts,
    isPinnedProject,
  ), [isPinnedProject, localWorkspaces, pinnedWorkspaces, projectSortMode]);
  const remoteProjectGroups = useMemo(() => visibleRemoteHosts.flatMap((host) => groupProjectsByRepository(
    sortRemoteWorkspacesForSidebar(host.workspaces, projectSortMode),
    projectSortMode,
    remoteProjectFacts,
    isPinnedProject,
  )), [isPinnedProject, projectSortMode, visibleRemoteHosts]);

  const sidebarSections: SidebarSection[] = [
    ...(showLocalSpace && noProjectWorkspaces.length > 0 ? [{
      id: 'no-project', title: t('projectless_chats'), defaultOrder: -1, workspaceIds: [],
      content: <SidebarMenu>{noProjectWorkspaces.map((ws) => <SidebarMenuItem key={ws.id}>
        <WorkspaceChats workspaceId={ws.id} runtimeUrl={runtimeUrl} isRemote={false}
          isAuthenticated={isAuthenticated} isExpanded
          shownChatKeys={shownChatKeys} isChatRoute={isChatRoute}
          onOpenChat={onOpenChat} onOpenChatInSplit={onOpenChatInSplit}
          onRenameChat={onRenameChat} onPinChat={onPinChat} onArchiveChat={onArchiveChat} onForkChat={onForkChat} />
      </SidebarMenuItem>)}</SidebarMenu>,
    }] : []),
    ...(showLocalSpace && explorationWorkspaces.length > 0
      ? [{
          id: 'exploration',
          title: t('exploration'),
          defaultOrder: 0,
          workspaceIds: explorationWorkspaces.map((workspace) => workspace.id),
          content: renderWorkspaceRows(explorationWorkspaces),
        }]
      : []),
    ...(showLocalSpace && mrHubLocalWorkspaces.length > 0
      ? [{
          id: 'mr-hub-local',
          title: t('mr_hub_local'),
          defaultOrder: 1,
          workspaceIds: mrHubLocalWorkspaces.map((workspace) => workspace.id),
          content: renderWorkspaceRows(mrHubLocalWorkspaces),
        }]
      : []),
  ];

  const renderRemoteWorkspaceRows = (items: RemoteHostWithStatus['workspaces']) => (
    <SidebarMenu>
      {items.map((rw) => (
        <RemoteWorkspaceRow
          key={rw.id}
          workspace={rw}
          isAvailable={activeSpace.connected}
          isExpanded={expanded.has(rw.id)}
          isPinned={pinnedWorkspaceSet.has(rw.id)}
          onToggleExpand={() => toggleExpand(rw.id)}
          onTogglePinned={() => toggleWorkspacePinned(rw.id)}
          onEdit={async (patch) => {
            await getElectronAPI().updateRemoteWorkspace(rw.id, patch);
            await Promise.all([
              queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
              queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() }),
            ]);
          }}
          runtimeUrl={activeSpace.runtimeUrl}
          isAuthenticated={isAuthenticated}
          shownChatKeys={shownChatKeys}
          isChatRoute={isChatRoute}
          onRemove={async () => {
            await getElectronAPI().removeRemoteWorkspace(rw.id);
            await Promise.all([
              queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
              queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() }),
            ]);
          }}
          onNewChatInWorkspace={onNewChatInWorkspace}
          onOpenChat={onOpenChat}
          onOpenChatInSplit={onOpenChatInSplit}
          onRenameChat={onRenameChat}
          onPinChat={onPinChat}
          onArchiveChat={onArchiveChat}
          onForkChat={onForkChat}
        />
      ))}
    </SidebarMenu>
  );

  // Standalone projects list straight under the header; each repository
  // with worktrees follows as a section, like Exploration below it.
  const projectGroups = showLocalSpace
    ? localProjectGroups.map((group) => ({
        key: group.key,
        title: repositoryGroupTitle(group, localProjectFacts),
        ids: group.projects.map((project) => project.id),
        rows: renderWorkspaceRows(group.projects),
      }))
    : sshAvailable
      ? remoteProjectGroups.map((group) => ({
          key: group.key,
          title: repositoryGroupTitle(group, remoteProjectFacts),
          ids: group.projects.map((project) => project.id),
          rows: renderRemoteWorkspaceRows(group.projects),
        }))
      : [];
  const standaloneProjects = showLocalSpace
    ? localProjectGroups.filter((group) => group.projects.length === 1).flatMap((group) => group.projects)
    : [];
  const standaloneRemoteProjects = !showLocalSpace && sshAvailable
    ? remoteProjectGroups.filter((group) => group.projects.length === 1).flatMap((group) => group.projects)
    : [];
  const repositorySections = projectGroups.filter((group) => group.ids.length > 1);
  const mainProjectIds = projectGroups.flatMap((group) => group.ids);
  const mainProjectList = showLocalSpace ? (
    workspacesLoading && rawWorkspaces.length === 0 ? (
      <div className="space-y-1 px-2">
        {[1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-7 w-full" />
        ))}
      </div>
    ) : standaloneProjects.length > 0 ? (
      renderWorkspaceRows(standaloneProjects)
    ) : rawWorkspaces.length === 0 ? (
      <p className="px-2 py-1 text-xs text-sidebar-muted-foreground">
        {t('no_local_workspaces')}
      </p>
    ) : null
  ) : standaloneRemoteProjects.length > 0 ? (
    renderRemoteWorkspaceRows(standaloneRemoteProjects)
  ) : null;

  const orderedSidebarSections = [...sidebarSections].sort((left, right) => {
    const leftOrder = workspaceSectionOrder.indexOf(left.id);
    const rightOrder = workspaceSectionOrder.indexOf(right.id);
    const leftRank = leftOrder === -1 ? Number.MAX_SAFE_INTEGER : leftOrder;
    const rightRank = rightOrder === -1 ? Number.MAX_SAFE_INTEGER : rightOrder;
    return leftRank - rightRank || left.defaultOrder - right.defaultOrder;
  });

  const moveSectionDown = (sectionId: string) => {
    const ids = orderedSidebarSections.map((section) => section.id);
    const index = ids.indexOf(sectionId);
    if (index === -1 || index >= ids.length - 1) return;
    const next = [...ids];
    [next[index], next[index + 1]] = [next[index + 1]!, next[index]!];
    setWorkspaceSectionOrder(next);
  };

  const toggleSectionWorkspaceRows = (workspaceIds: string[]) => {
    if (workspaceIds.length === 0) return;
    const allCollapsed = workspaceIds.every((workspaceId) => !expanded.has(workspaceId));
    if (allCollapsed) {
      expandWorkspaces(workspaceIds);
    } else {
      collapseWorkspaces(workspaceIds);
    }
  };

  return (
    <SidebarRoot variant="inset" collapsible="offcanvas" className="cairnly-renderer-sidebar">
      {/* Fixed header — history nav + primary nav stay pinned while the
          workspaces list below scrolls independently. History buttons hide
          in icon-rail mode where horizontal space is too tight. */}
      <SidebarHeader className="drag gap-1.5 px-1.5 py-0">
        {!customTitleBar && (
          <div className="flex items-center gap-1 text-muted-foreground group-data-[collapsible=icon]:hidden">
            <div aria-hidden className={cn('traffic-light', !showTrafficLightSpacer && 'hidden')} />
            <SidebarTrigger title={t('toggle_sidebar')} className="text-sm [&_svg]:size-[1em]" />
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-sm [&_svg]:size-[1em]"
              onClick={onOpenSearch}
              title={t('search_tooltip', { shortcut: formatBinding(shortcuts['palette.open']) })}
            >
              <Search />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="ml-auto h-7 w-7 text-sm [&_svg]:size-[1em]"
              disabled={!historyState.canGoBack}
              onClick={() => router.history.back()}
              title={t('back_button', { shortcut: formatBinding(shortcuts['history.back']) })}
            >
              <ArrowLeft />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-sm [&_svg]:size-[1em]"
              disabled={!historyState.canGoForward}
              onClick={() => router.history.forward()}
              title={t('forward_button', { shortcut: formatBinding(shortcuts['history.forward']) })}
            >
              <ArrowRight />
            </Button>
          </div>
        )}

        {chatModeEnabled && (
          <>
            <div className="no-drag mb-2 flex w-full justify-center group-data-[collapsible=icon]:hidden">
              <ChatModeSwitch
                mode={defaults.chatMode}
                onModeChange={handleChatModeChange}
                className="w-full"
              />
            </div>
            <SidebarMenu className="no-drag hidden group-data-[collapsible=icon]:block">
              <SidebarMenuItem>
                <SidebarMenuButton
                  size="sm"
                  onClick={() => handleChatModeChange(defaults.chatMode === 'chat' ? 'code' : 'chat')}
                  tooltip={defaults.chatMode === 'chat' ? t('switch_to_code') : t('switch_to_chat')}
                >
                  {defaults.chatMode === 'chat' ? <MessageCircle /> : <CodeIcon size="1em" />}
                  <span>{defaults.chatMode === 'chat' ? t('chat_mode') : t('code_mode')}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </>
        )}

        <SidebarMenu className="no-drag cairnly-renderer-sidebar-primary-actions gap-0.5">
          <SidebarMenuItem>
            <SidebarMenuButton
              size="sm"
              onClick={onNewChat}
              disabled={isAuthenticated && !spacesReady}
              tooltip={t('new_chat_tooltip')}
              className="h-7 rounded-md px-2 text-sm font-normal"
            >
              <PlusCircle />
              <span>{t('new_chat')}</span>
              <ShortcutKeys
                action="chat.new"
                className={SIDEBAR_ROW_SHORTCUT_CLASS}
                keyClassName={SIDEBAR_ROW_SHORTCUT_KEY_CLASS}
              />
            </SidebarMenuButton>
          </SidebarMenuItem>
          {/* Expanded: Search lives in the top arrow row. This row is the
              icon-rail (collapsed) fallback so search stays reachable there. */}
          <SidebarMenuItem className="hidden group-data-[collapsible=icon]:block">
            <SidebarMenuButton
              size="sm"
              onClick={onOpenSearch}
              tooltip={t('search_tooltip', { shortcut: formatBinding(shortcuts['palette.open']) })}
              className="h-7 rounded-md px-2 text-sm font-normal"
            >
              <Search />
              <span>{t('search')}</span>
              <ShortcutKeys
                action="palette.open"
                className={SIDEBAR_ROW_SHORTCUT_CLASS}
                keyClassName={SIDEBAR_ROW_SHORTCUT_KEY_CLASS}
              />
            </SidebarMenuButton>
          </SidebarMenuItem>
          {onOpenManager && (
            <SidebarMenuItem>
              <SidebarMenuButton size="sm" onClick={onOpenManager} tooltip={t('coordinator')} className="h-7 rounded-md px-2 text-sm font-normal">
                <CoordinatorIcon aria-hidden /><span>{t('coordinator')}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
        </SidebarMenu>
        <SidebarDestinations
          onOpenArtifacts={onOpenArtifacts}
          onOpenBots={onOpenBots}
          onOpenMarketplace={onOpenMarketplace}
          onOpenMrHub={onOpenMrHub}
          onOpenScheduledTasks={onOpenScheduledTasks}
          onOpenSettings={onOpenSettings}
        />
      </SidebarHeader>

      {/* No scrollbar, as T3's sidebar (hideScrollbars): an 8px bar took its
          width from the rows' right side only, and the fades show there is more. */}
      <SidebarContent ref={spaceTransitionRef} data-space-id={spacesReady ? activeSpace.id : undefined}
        className="[scrollbar-width:none]"
        aria-busy={spacesLoading || remoteProjectsLoading || (showLocalSpace && workspacesLoading)}>
        {spacesLoading && <div aria-hidden className="flex flex-col gap-2 p-2">
          <Skeleton className="h-4 w-24 motion-reduce:animate-none" />
          <Skeleton className="h-7 w-full motion-reduce:animate-none" />
          <Skeleton className="h-7 w-3/4 motion-reduce:animate-none" />
        </div>}
        <SidebarProjectsHeader
          grouping={projectGrouping}
          sortMode={projectSortMode}
          onGroupingChange={setProjectGrouping}
          onSortModeChange={setProjectSortMode}
          onAddProject={onAddWorkspace}
          addProjectDisabled={isAuthenticated && !spacesReady}
          anyProjectExpanded={mainProjectIds.length > 0 ? mainProjectIds.some((id) => expanded.has(id)) : null}
          onToggleProjectsExpanded={() => toggleSectionWorkspaceRows(mainProjectIds)}
        />
        {remoteProjectsLoading && <div role="status" data-space-projects-loading className="flex flex-col gap-2 px-2 py-1">
          <span className="text-xs text-sidebar-muted-foreground">{t('space_loading_projects', { name: activeSpace.name })}</span>
          <div aria-hidden className="flex flex-col gap-2">
            {[1, 2, 3].map(i => <Skeleton key={i} className="h-7 w-full motion-reduce:animate-none" />)}
          </div>
        </div>}
        {projectGrouping === 'none' || projectGrouping === 'scheduled' ? (
          remoteProjectsLoading && !flatChats.labels.size ? null : <FlatChatList
            groupBy={projectGrouping === 'scheduled' ? 'task' : 'shelf'}
            sources={flatChats.sources}
            projectLabels={flatChats.labels}
            projectBranches={flatChats.branches}
            projectAppearances={flatChats.appearances}
            sortMode={projectSortMode}
            isAuthenticated={isAuthenticated}
            shownChatKeys={shownChatKeys}
            isChatRoute={isChatRoute}
            onOpenChat={onOpenChat}
            onOpenChatInSplit={onOpenChatInSplit}
            onRenameChat={onRenameChat}
            onPinChat={onPinChat}
            onSetChatDone={onSetChatDone}
            onArchiveChat={onArchiveChat}
            onForkChat={onForkChat}
          />
        ) : (
          <>
          {mainProjectList && (
            <SidebarGroup className="py-1" data-sidebar-projects>
              <SidebarGroupContent>{mainProjectList}</SidebarGroupContent>
            </SidebarGroup>
          )}
          {repositorySections.map((group) => {
            const sectionId = `repository:${group.key}`;
            return (
              <SidebarWorkspaceSection
                key={sectionId}
                title={group.title}
                isCollapsed={collapsedSections.has(sectionId)}
                areWorkspaceRowsCollapsed={group.ids.every((workspaceId) => !expanded.has(workspaceId))}
                onToggleCollapsed={() => toggleSectionCollapsed(sectionId)}
                onToggleWorkspaceRows={() => toggleSectionWorkspaceRows(group.ids)}
                canToggleWorkspaceRows
                dataRepository
              >
                {group.rows}
              </SidebarWorkspaceSection>
            );
          })}
          {orderedSidebarSections.map((section, index) => {
            return (
              <SidebarWorkspaceSection
                 key={section.id}
                 title={section.title}
                 isCollapsed={collapsedSections.has(section.id)}
                 canMoveDown={index < orderedSidebarSections.length - 1}
                 areWorkspaceRowsCollapsed={section.workspaceIds.every((workspaceId) => !expanded.has(workspaceId))}
                 onToggleCollapsed={() => toggleSectionCollapsed(section.id)}
                 onToggleWorkspaceRows={() => toggleSectionWorkspaceRows(section.workspaceIds)}
                 onMoveDown={() => moveSectionDown(section.id)}
                 canToggleWorkspaceRows={section.workspaceIds.length > 0}
               >
                {section.content}
              </SidebarWorkspaceSection>
             );
           })}
          </>
        )}
      </SidebarContent>

      <SidebarFooter className="bg-transparent px-2 py-0">
        <SpaceSwitcher
          variant="footer"
          allowCreate={sshAvailable}
          footerActions={{ onNewChat, onNewIssue: openFeedback, onOpenSettings }}
          footerLeading={<SidebarFooterActions
            userName={userName}
            userEmail={userEmail}
            userAvatarUrl={userAvatarUrl}
            onOpenProfile={onOpenProfile}
            onOpenFeedback={openFeedback}
            onOpenSettings={onOpenSettings}
          />}
        />
      </SidebarFooter>

      <SidebarRail />
    </SidebarRoot>
  );
}

// ── Destinations ─────────────────────────────────────────────────────────────

/**
 * The places that aren't chats (Artifacts, Marketplace, MR Hub,
 * Scheduled, Settings), as one quiet row of icons under New Chat, so
 * the list below is all work. Each is also in the command palette.
 */
function SidebarDestinations({
  onOpenArtifacts,
  onOpenBots,
  onOpenMarketplace,
  onOpenMrHub,
  onOpenScheduledTasks,
  onOpenSettings,
}: Pick<SidebarProps, 'onOpenArtifacts' | 'onOpenBots' | 'onOpenMarketplace' | 'onOpenMrHub' | 'onOpenScheduledTasks' | 'onOpenSettings'>) {
  const { t } = useSidebarTranslation();
  // With run chats out of the inbox, this is the only thing left in the
  // sidebar that can say a run is waiting on you.
  const scheduledRuntimeUrl = useRuntimeUrl() || '';
  const scheduledTasks = useScheduledTasks(scheduledRuntimeUrl);
  const needsYou = (scheduledTasks.data ?? []).filter(
    (task) => attentionReason(task) !== null,
  ).length;
  const destinations = [
    onOpenArtifacts && { id: 'artifacts', label: t('artifacts'), icon: Shapes, onOpen: onOpenArtifacts },
    onOpenBots && { id: 'bots', label: t('bots'), icon: Bot, onOpen: onOpenBots },
    onOpenMarketplace && { id: 'marketplace', label: t('marketplace'), icon: Store, onOpen: onOpenMarketplace },
    onOpenMrHub && { id: 'mr-hub', label: 'MR Hub', icon: GitPullRequestArrow, onOpen: onOpenMrHub },
    onOpenScheduledTasks && {
      id: 'scheduled-tasks',
      label: t('scheduled_tasks'),
      icon: CalendarClock,
      onOpen: onOpenScheduledTasks,
    },
    // Last: it is about the app rather than a place work happens.
    onOpenSettings && { id: 'settings', label: t('settings'), icon: Settings, onOpen: onOpenSettings },
  ].filter(Boolean) as Array<{ id: string; label: string; icon: typeof Shapes; onOpen: () => void }>;
  if (destinations.length === 0) return null;
  return (
    <nav
      aria-label={t('destinations')}
      data-sidebar-destinations
      className="no-drag flex items-center gap-0.5 px-1 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:px-0"
    >
      {destinations.map(({ id, label, icon: Icon, onOpen }) => {
        const badge = id === 'scheduled-tasks' ? needsYou : 0;
        return (
        <Tooltip key={id}>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon"
                onClick={onOpen}
                aria-label={badge > 0 ? t('scheduled_tasks_needs_you', { label, count: badge }) : label}
                data-sidebar-destination={id}
                className="relative size-7 text-sidebar-muted-foreground hover:bg-hover hover:text-sidebar-foreground [&_svg]:size-4"
              />
            }
          >
            <Icon strokeWidth={1.75} />
            {badge > 0 && (
              <span
                data-scheduled-badge
                className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-warning px-1 text-2xs font-medium text-warning-contrast"
              >
                {badge > 9 ? '9+' : badge}
              </span>
            )}
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {badge > 0 ? t('scheduled_tasks_needs_you_tooltip', { label, count: badge }) : label}
          </TooltipContent>
        </Tooltip>
        );
      })}
    </nav>
  );
}

// ── Footer actions ───────────────────────────────────────────────────────────

type SidebarFooterActionsProps = {
  userName?: string | null;
  userEmail?: string | null;
  userAvatarUrl?: string | null;
  onOpenProfile?: () => void;
  onOpenFeedback?: () => void;
  onOpenSettings?: () => void;
};

function SidebarFooterActions({
  userName,
  userEmail,
  userAvatarUrl,
  onOpenProfile,
  onOpenFeedback,
  onOpenSettings,
}: SidebarFooterActionsProps) {
  const { t } = useSidebarTranslation();
  const profileTitle = t('profile_tooltip');
  const displayName = userName ?? userEmail ?? t('profile');
  // Owned here rather than by the menu, which unmounts while closed.
  const updater = useSidebarUpdater();
  const updateReady = updater.status === 'ready';
  const openFeedback = onOpenFeedback ?? (() => {
    void getElectronAPI().openExternalUrl(FEEDBACK_URL);
  });

  // Just the avatar: account, settings, feedback and updates live in its
  // menu, and a dot on it flags an update ready to install.
  return (
    <SidebarMenu className="w-auto shrink-0">
      <SidebarMenuItem>
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger
              render={
                <DropdownMenuTrigger
                  render={
                    <SidebarMenuButton
                      size="sm"
                      aria-label={t('account_menu')}
                      className="relative h-8 w-8 justify-center rounded-md p-1 group-data-[collapsible=icon]:p-1!"
                    />
                  }
                />
              }
            >
              <Avatar className="size-6 border border-sidebar-border/70 bg-sidebar-accent">
                {userAvatarUrl ? <AvatarImage src={userAvatarUrl} alt={displayName} /> : null}
                <AvatarFallback className="bg-sidebar-accent text-2xs font-semibold text-sidebar-accent-foreground">
                  {userInitials(displayName)}
                </AvatarFallback>
              </Avatar>
              {updateReady && (
                <span
                  aria-hidden
                  data-update-ready
                  className="absolute right-0.5 top-0.5 size-2 rounded-full bg-success ring-2 ring-sidebar"
                />
              )}
            </TooltipTrigger>
            <TooltipContent side="top">{updateReady ? updater.label : displayName}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent side="top" align="start" className="w-56">
            <DropdownMenuLabel className="flex min-w-0 flex-col gap-0.5 font-normal">
              <span className="truncate text-sm font-medium text-foreground">{displayName}</span>
              {userEmail && userEmail !== displayName && (
                <span className="truncate text-xs text-muted-foreground">{userEmail}</span>
              )}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onOpenProfile}>
              <UserRound /> {profileTitle}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onOpenSettings}>
              <Settings /> {t('settings')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={openFeedback}>
              <TriangleAlert /> {t('feedback_issues')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <SidebarUpdateMenuItem updater={updater} />
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
      {updater.confirmDialog}
    </SidebarMenu>
  );
}

// ── Workspace row ────────────────────────────────────────────────────────────

type WorkspaceRowProps = {
  workspace: SidebarWorkspaceSummary;
  isExpanded: boolean;
  isPinned: boolean;
  onToggleExpand: (workspaceId: string) => void;
  onTogglePinned: (workspaceId: string) => void;
  shownChatKeys: ReadonlySet<string>;
  isChatRoute: boolean;
  runtimeUrl: string | null;
  isAuthenticated: boolean;
  onOpenChat: (workspaceId: string, chatId: string) => void;
  onOpenChatInSplit?: (workspaceId: string, chatId: string) => void;
  onNewChatInWorkspace: (workspaceId: string) => void;
  onRenameChat: (workspaceId: string, chatId: string, title: string) => void;
  onPinChat: (workspaceId: string, chatId: string, pinned: boolean) => void;
  onArchiveChat: (workspaceId: string, chatId: string) => void;
  onForkChat?: (workspaceId: string, chatId: string) => void;
  onEditWorkspace: (workspaceId: string, patch: WorkspaceEditPatch) => Promise<void>;
  onDeleteWorkspace: (
    workspaceId: string,
    request?: DeleteLocalWorkspaceRequest,
  ) => Promise<DeleteLocalWorkspaceResult>;
  onSelectFolder: (path: string) => void;
};

/**
 * After a Git worktree's name. 12px like the full-screen mark: `size-3!`
 * beats the sidebar's 1rem sizing of every menu-button svg (globals.css).
 */
function WorkspaceWorktreeMark({ label }: { label: string }) {
  return (
    <SplitIcon
      data-workspace-worktree
      className="ml-1 size-3! shrink-0 rotate-90 overflow-visible text-sidebar-muted-foreground"
      aria-label={label}
    >
      <title>{label}</title>
    </SplitIcon>
  );
}

/**
 * After a workspace's name while a pane shows it in full screen: thin corner
 * brackets — the full-screen control's shape — small and dim, so it reads as
 * a note on the row rather than a control. `size-3!` beats the sidebar's
 * 1rem sizing of every menu-button svg (globals.css), like WorkspaceIcon.
 */
function WorkspaceFullScreenMark() {
  const { t } = useSidebarTranslation();
  return (
    <span
      role="img"
      data-workspace-full-screen
      className="ml-1 flex shrink-0 text-sidebar-muted-foreground/55"
      title={t('workspace_full_screen')}
      aria-label={t('workspace_full_screen')}
    >
      <Maximize aria-hidden className="size-3!" strokeWidth={1.75} />
    </span>
  );
}

const WorkspaceRow = memo(function WorkspaceRow({
  workspace: ws,
  isExpanded,
  isPinned,
  onToggleExpand,
  onTogglePinned,
  shownChatKeys,
  isChatRoute,
  runtimeUrl,
  isAuthenticated,
  onOpenChat,
  onOpenChatInSplit,
  onNewChatInWorkspace,
  onRenameChat,
  onPinChat,
  onArchiveChat,
  onForkChat,
  onEditWorkspace,
  onDeleteWorkspace,
  onSelectFolder,
}: WorkspaceRowProps) {
  const { t, tc, te } = useSidebarTranslation();
  const router = useRouter();
  const queryClient = useQueryClient();
  const fullScreen = useActiveChatStore((state) => (
    showsFullScreenMark(isChatRoute, state.fullScreenWorkspaceIds, ws.id)
  ));
  const { activeSpace } = useActiveSpace();
  const worktreeOwner = useSpaceActionOwner(['worktree', ws.id], isAuthenticated && activeSpace.workspaceIds.includes(ws.id));
  // Keep the chat sub-list mounted once a workspace has been expanded at
  // least once. Collapsing hides rather than unmounts so the query cache,
  // scroll position, and DOM stay put — avoids the jumpy refetch-on-expand
  // behaviour that used to shove neighbor workspaces around on every toggle.
  const [hasBeenExpanded, setHasBeenExpanded] = useState(isExpanded);
  const [editOpen, setEditOpen] = useState(false);
  const [rowMenuOpen, setRowMenuOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [activeAgentsDeleteOpen, setActiveAgentsDeleteOpen] = useState(false);
  const [activeAgentCount, setActiveAgentCount] = useState(0);
  const [worktreeOpen, setWorktreeOpen] = useState(false);
  const [worktreeName, setWorktreeName] = useState('');
  const [branchName, setBranchName] = useState('');
  const [isBranchNameEditing, setIsBranchNameEditing] = useState(false);
  const [isBranchNameCustomized, setIsBranchNameCustomized] = useState(false);
  const [worktreeLocation, setWorktreeLocation] = useState('');
  const [isWorktreeLocationEditing, setIsWorktreeLocationEditing] = useState(false);
  const [isCreatingWorktree, setIsCreatingWorktree] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [createWorktreeError, setCreateWorktreeError] = useState<string | null>(null);
  useEffect(() => {
    setWorktreeOpen(false);
    setIsCreatingWorktree(false);
    setCreateWorktreeError(null);
  }, [worktreeOwner.key, worktreeOwner.enabled]);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const branchNameInputRef = useRef<HTMLInputElement>(null);
  const worktreeLocationInputRef = useRef<HTMLInputElement>(null);

  // Fast Refresh can preserve the previous hook slots while this dialog is
  // open. Normalize at the render boundary so a transient legacy value never
  // reaches an input or `.trim()` call.
  const worktreeNameValue = normalizeWorktreeDialogText(worktreeName);
  const branchNameValue = normalizeWorktreeDialogText(branchName);
  const worktreeLocationValue = normalizeWorktreeDialogText(worktreeLocation);
  const createWorktreeErrorId = `worktree-create-error-${ws.id}`;
  const isGitWorktree = isWorkspaceGitWorktree(ws);
  const worktreeTooltip = ws.worktree
    ? t('worktree_tooltip', {
        branch: ws.worktree.branch,
        source: ws.worktree.sourceWorkspaceRoot,
      })
    : t('git_worktree_tooltip');

  const defaultWorktreeLocationPreview = t('worktree_location_hint', {
    name: worktreeNameValue.trim()
      ? safeWorktreePathSegment(worktreeNameValue.trim())
      : '…',
  });

  const handleWorktreeOpenChange = useCallback((open: boolean) => {
    if (!open && isCreatingWorktree) return;
    setWorktreeOpen(open);
    if (!open) setCreateWorktreeError(null);
  }, [isCreatingWorktree]);

  const handleDeleteOpenChange = useCallback((open: boolean) => {
    if (!open && isDeleting) return;
    setDeleteOpen(open);
    if (!open) setDeleteError(null);
  }, [isDeleting]);

  const handleActiveAgentsDeleteOpenChange = useCallback((open: boolean) => {
    if (!open && isDeleting) return;
    setActiveAgentsDeleteOpen(open);
    if (!open) setDeleteError(null);
  }, [isDeleting]);

  useEffect(() => {
    if (isExpanded) setHasBeenExpanded(true);
  }, [isExpanded]);

  const saveWorkspaceEdit = useCallback(
    (patch: WorkspaceEditPatch) => onEditWorkspace(ws.id, patch),
    [onEditWorkspace, ws.id],
  );

  const confirmDelete = async (force = false) => {
    setDeleteError(null);
    setIsDeleting(true);
    const deleted = await settle(() => onDeleteWorkspace(ws.id, { force }));
    setIsDeleting(false);
    if (!deleted.ok) {
      setDeleteError(messageFromElectronError(deleted.error, t('failed_delete_workspace'), te));
      return;
    }
    const result = deleted.value;
    if (result.status === 'requires_confirmation') {
      setActiveAgentCount(result.activeAgentCount);
      setDeleteOpen(false);
      setActiveAgentsDeleteOpen(true);
      return;
    }
    setDeleteOpen(false);
    setActiveAgentsDeleteOpen(false);
  };

  const createWorktree = async () => {
    const branch = branchNameValue.trim();
    const workspaceName = worktreeNameValue.trim();
    const location = worktreeLocationValue.trim();
    if (!workspaceName || !branch) return;
    const lease = worktreeOwner.tryCapture();
    if (!lease) return;
    setCreateWorktreeError(null);
    setIsCreatingWorktree(true);
    const creation = await settle(() => getElectronAPI().createWorktreeWorkspace(ws.id, {
      workspaceName,
      branchName: branch,
      ...(location ? { location } : {}),
    }, lease.owner));
    if (!creation.ok) {
      if (lease.isCurrent()) {
        setCreateWorktreeError(messageFromElectronError(creation.error, t('failed_create_worktree'), te));
        setIsCreatingWorktree(false);
      }
      return;
    }
    const created = creation.value;

    await settleWorktreePostCommitEffects([
      {
        label: 'closing creation dialog',
        run: () => setWorktreeOpen(false),
      },
      {
        label: 'clearing reused workspace Git cache',
        // Workspace ids are deterministic by path. Never let a removed
        // workspace's persisted Git data bleed into a newly-created worktree.
        run: () => clearGitWorkspace(queryClient, created.id),
      },
      {
        label: 'expanding created workspace',
        run: () => useSidebarUiStore.getState().expandWorkspace(created.id),
      },
      {
        label: 'opening created workspace',
        run: () => router.navigate({
          to: '/workspace/$workspaceId/chat/new',
          params: { workspaceId: created.id },
        }),
      },
      {
        label: 'invalidating source workspace Git cache',
        run: () => invalidateGitWorkspace(queryClient,
          ws.id,
        ),
      },
      {
        label: 'refreshing workspace list',
        run: () => queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() }),
      },
    ], (label, error) => warnAfterCommittedWorktreeMutation('creation', label, error), lease.isCurrent);
    if (lease.isCurrent()) setIsCreatingWorktree(false);
  };

  const workspaceMenuEntries: ActionMenuEntry[] = [
    {
      type: 'item',
      id: 'workspace-pin',
      label: isPinned ? t('unpin_workspace') : t('pin_workspace'),
      icon: Pin,
      onSelect: () => onTogglePinned(ws.id),
    },
    ...(!isExplorationWorkspace(ws) ? [{
      type: 'item' as const,
      id: 'workspace-create-worktree',
      enabled: worktreeOwner.enabled,
      label: t('create_worktree'),
      icon: SplitIcon,
      onSelect: () => {
        // Named after the main project (`cairnly-grizzly`); the user can rename.
        const labels = knownWorkspaceLabels(queryClient);
        const name = suggestWorktreeName(mainProjectName(ws, (id) => labels.get(id)), labels.values());
        setCreateWorktreeError(null);
        setWorktreeName(name);
        setBranchName(worktreeBranchNameFromWorkspaceName(name));
        setIsBranchNameEditing(false);
        setIsBranchNameCustomized(false);
        setWorktreeLocation('');
        setIsWorktreeLocationEditing(false);
        setWorktreeOpen(true);
      },
    }] : []),
    {
      type: 'item',
      id: 'workspace-edit',
      label: t('edit_workspace'),
      icon: Pencil,
      onSelect: () => setEditOpen(true),
    },
    { type: 'separator' },
    {
      type: 'item',
      id: 'workspace-remove',
      label: ws.worktree ? t('keep_worktree_files') : t('delete_workspace'),
      icon: Trash2,
      destructive: !ws.worktree,
      onSelect: () => {
        setDeleteError(null);
        setDeleteOpen(true);
      },
    },
  ];

  const hoverSuppressed = rowMenuOpen || editOpen || deleteOpen || activeAgentsDeleteOpen || worktreeOpen;

  return (
    <SidebarMenuItem>
      <ActionContextMenu entries={workspaceMenuEntries} onOpenChange={setRowMenuOpen}>
        <div className="group/workspace-row relative">
        <SidebarRowHoverCard
          label={ws.label}
          openDelay={WORKSPACE_HOVER_OPEN_DELAY_MS}
          suppressed={hoverSuppressed}
          contentClassName={WORKSPACE_HOVER_CARD_CLASS}
          renderContent={() => (
            <WorkspaceHoverCardBody
              workspaceId={ws.id}
              label={ws.label}
              location={ws.workspace_root}
              appearance={ws.appearance}
              runtimeUrl={runtimeUrl}
              isRemote={false}
              isAvailable
              isWorktree={isGitWorktree}
              gitIdentity={ws.git_identity}
              canLoadChats={isAuthenticated && Boolean(runtimeUrl)}
              pinned={isPinned}
              onTogglePinned={() => onTogglePinned(ws.id)}
              onOpenSettings={() => setEditOpen(true)}
            />
          )}
        >
        <SidebarMenuButton
          size="sm"
          // Workspace folders are not highlighted as active — only chats are.
          // The active state is owned by the dock's focused chat (zustand
          // active-chat store), and that highlight lives on the chat row.
          // A workspace shown in full screen gets a quiet mark after its name.
          onClick={() => {
            // Folder click is just expand/collapse — no navigation, no new
            // chat. Use the "+" action (or click an existing chat) to open
            // a chat in this workspace.
            onToggleExpand(ws.id);
          }}
          className={cn(
            // T3 Code's project folder header: a 32px row, the name in medium weight.
            'h-8 gap-2.5 rounded-md text-sm font-medium text-sidebar-foreground/90 hover:bg-hover group-hover/workspace-row:bg-hover',
            SIDEBAR_WORKSPACE_ROW_ACTIONS_GUTTER,
          )}
        >
          {/* Folder icon when expanded; collapsed icon-rail mode shows the
              workspace's 2-letter initials instead so users can identify
              workspaces at a glance without expanding the sidebar. */}
          <span className="flex shrink-0 group-data-[collapsible=icon]:hidden">
            <WorkspaceIcon appearance={ws.appearance} expanded={isExpanded} className="size-4!" />
          </span>
          <span
            className="hidden h-5 w-5 shrink-0 items-center justify-center rounded-sm bg-sidebar-accent/40 text-xs font-semibold uppercase tracking-tight text-sidebar-foreground group-data-[collapsible=icon]:flex"
            aria-hidden
          >
            {workspaceInitials(ws.label)}
          </span>
          <span className="truncate">{ws.label}</span>
          {isGitWorktree && <WorkspaceWorktreeMark label={worktreeTooltip} />}
          {fullScreen && <WorkspaceFullScreenMark />}
          {isPinned && <Pin aria-hidden data-workspace-pinned className="ml-1 size-3! shrink-0 text-primary/70" />}
        </SidebarMenuButton>
        </SidebarRowHoverCard>
        <ChevronDown
          aria-hidden
          data-workspace-chevron
          // T3's folder chevron: it turns when the folder closes and gives way
          // to the row's actions on hover.
          className={cn(
            'pointer-events-none absolute right-2.5 top-1/2 size-3 -translate-y-1/2 text-sidebar-muted-foreground transition-[opacity,rotate] group-focus-within/menu-item:opacity-0 group-hover/menu-item:opacity-0 group-data-[collapsible=icon]:hidden',
            !isExpanded && '-rotate-90',
          )}
        />
        <div
          data-sidebar="menu-action"
          className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 transition-opacity group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 group-data-[collapsible=icon]:hidden md:opacity-0"
        >
          <Button
            variant="ghost"
            size="icon"
            className={SIDEBAR_ROW_ACTION_CLASS}
            onClick={() => onNewChatInWorkspace(ws.id)}
            title={t('new_chat_in_workspace')}
            aria-label={t('new_chat_in_workspace')}
          >
            <Plus className="h-3.5 w-3.5" />
          </Button>
          <ActionDropdownMenu
            entries={workspaceMenuEntries}
            onOpenChange={setRowMenuOpen}
            trigger={(
              <Button
                variant="ghost"
                size="icon"
                className={SIDEBAR_ROW_ACTION_CLASS}
                title={t('workspace_options')}
                aria-label={t('workspace_options')}
              >
                <Ellipsis className="h-3.5 w-3.5" />
              </Button>
            )}
          />
        </div>
        </div>
      </ActionContextMenu>

      <WorkspaceSettingsDialog
        workspace={{
          label: ws.label,
          appearance: ws.appearance,
          location: ws.workspace_root,
          revealPath: ws.workspace_root,
        }}
        open={editOpen}
        onOpenChange={setEditOpen}
        onSave={saveWorkspaceEdit}
      />

      <Dialog open={deleteOpen} onOpenChange={handleDeleteOpenChange}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {ws.worktree ? t('remove_worktree_title') : t('delete_workspace_title')}
            </DialogTitle>
            <DialogDescription>
              {ws.worktree ? t('remove_worktree_desc', { name: ws.label }) : t('delete_workspace_desc', { name: ws.label })}
            </DialogDescription>
          </DialogHeader>
          {deleteError && <p role="alert" className="text-sm text-destructive">{deleteError}</p>}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={isDeleting} />}>
              {tc('cancel')}
            </DialogClose>
            <Button
              variant={ws.worktree ? 'default' : 'destructive'}
              disabled={isDeleting}
              onClick={() => { void confirmDelete(); }}
            >
              {isDeleting
                ? t('deleting_workspace')
                : ws.worktree
                  ? t('keep_worktree_files')
                  : t('delete_workspace')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={activeAgentsDeleteOpen} onOpenChange={handleActiveAgentsDeleteOpenChange}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t('active_agents_removal_title')}</DialogTitle>
            <DialogDescription>
              {t('active_agents_removal_desc', {
                count: activeAgentCount,
                name: ws.label,
              })}
            </DialogDescription>
          </DialogHeader>
          {deleteError && <p role="alert" className="text-sm text-destructive">{deleteError}</p>}
          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={isDeleting} />}>
              {tc('cancel')}
            </DialogClose>
            <Button
              variant="destructive"
              disabled={isDeleting}
              onClick={() => { void confirmDelete(true); }}
            >
              {isDeleting ? t('deleting_workspace') : t('stop_agents_and_remove')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={worktreeOpen} onOpenChange={handleWorktreeOpenChange}>
        <DialogContent
          className="max-w-md"
          onEscapeKeyDown={(event) => {
            if (!isBranchNameEditing && !isWorktreeLocationEditing) return;
            event.preventDefault();
            setIsBranchNameEditing(false);
            setIsWorktreeLocationEditing(false);
          }}
        >
          <DialogHeader className="space-y-2.5">
            <DialogTitle>{t('create_worktree')}</DialogTitle>
            <DialogDescription>{t('create_worktree_desc')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <label className="block min-w-0 text-xs font-medium">
              {t('worktree_workspace_name')}
              <Input
                value={worktreeNameValue}
                onChange={(event) => {
                  const nextName = event.target.value;
                  setCreateWorktreeError(null);
                  setWorktreeName(nextName);
                  setBranchName((current) => worktreeBranchNameAfterWorkspaceNameChange(
                    nextName,
                    normalizeWorktreeDialogText(current),
                    isBranchNameCustomized,
                  ));
                }}
                className="mt-1"
                aria-invalid={Boolean(createWorktreeError)}
                aria-describedby={createWorktreeError ? createWorktreeErrorId : undefined}
                autoFocus
              />
            </label>
            <div className={cn(
              'grid text-xs',
              isBranchNameEditing || isWorktreeLocationEditing
                ? 'grid-cols-1 gap-2.5'
                : 'grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] gap-4',
            )}>
              <div className="flex min-w-0 items-center gap-1.5">
                <label className="shrink-0 font-medium" htmlFor={`worktree-branch-${ws.id}`}>
                  {t('worktree_branch')}:
                </label>
                {isBranchNameEditing ? (
                  <Input
                    ref={branchNameInputRef}
                    id={`worktree-branch-${ws.id}`}
                    value={branchNameValue}
                    onChange={(event) => {
                      setCreateWorktreeError(null);
                      setBranchName(event.target.value);
                      setIsBranchNameCustomized(true);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setIsBranchNameEditing(false);
                    }}
                    className="h-7 min-w-0 px-2 text-xs"
                    aria-invalid={Boolean(createWorktreeError)}
                    aria-describedby={createWorktreeError ? createWorktreeErrorId : undefined}
                  />
                ) : (
                  <span className="min-w-0 flex-1 truncate text-muted-foreground" title={branchNameValue}>
                    {branchNameValue || '…'}
                  </span>
                )}
                <Button
                  type="button"
                  variant="link"
                  className="h-auto shrink-0 p-0 text-xs"
                  aria-label={`${isBranchNameEditing ? tc('done') : tc('edit')}: ${t('worktree_branch')}`}
                  onClick={() => {
                    setIsBranchNameEditing((editingBranch) => !editingBranch);
                    if (!isBranchNameEditing) {
                      setIsWorktreeLocationEditing(false);
                      requestAnimationFrame(() => branchNameInputRef.current?.focus());
                    }
                  }}
                >
                  {isBranchNameEditing ? tc('done') : tc('edit')}
                </Button>
              </div>
              <div className="flex min-w-0 items-center gap-1.5">
                <label className="shrink-0 font-medium" htmlFor={`worktree-location-${ws.id}`}>
                  {t('worktree_location')}:
                </label>
                {isWorktreeLocationEditing ? (
                  <Input
                    ref={worktreeLocationInputRef}
                    id={`worktree-location-${ws.id}`}
                    value={worktreeLocationValue}
                    placeholder={defaultWorktreeLocationPreview}
                    onChange={(event) => {
                      setCreateWorktreeError(null);
                      setWorktreeLocation(event.target.value);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setIsWorktreeLocationEditing(false);
                    }}
                    className="h-7 min-w-0 px-2 text-xs"
                    aria-invalid={Boolean(createWorktreeError)}
                    aria-describedby={createWorktreeError ? createWorktreeErrorId : undefined}
                  />
                ) : (
                  <span
                    className="min-w-0 flex-1 truncate text-muted-foreground"
                    title={worktreeLocationValue.trim() || defaultWorktreeLocationPreview}
                  >
                    {worktreeLocationValue.trim() || defaultWorktreeLocationPreview}
                  </span>
                )}
                <Button
                  type="button"
                  variant="link"
                  className="h-auto shrink-0 p-0 text-xs"
                  aria-label={`${isWorktreeLocationEditing ? tc('done') : tc('edit')}: ${t('worktree_location')}`}
                  onClick={() => {
                    setIsWorktreeLocationEditing((editingLocation) => !editingLocation);
                    if (!isWorktreeLocationEditing) {
                      setIsBranchNameEditing(false);
                      requestAnimationFrame(() => worktreeLocationInputRef.current?.focus());
                    }
                  }}
                >
                  {isWorktreeLocationEditing ? tc('done') : tc('edit')}
                </Button>
              </div>
            </div>
            {createWorktreeError && (
              <p id={createWorktreeErrorId} role="alert" className="text-sm text-destructive">
                {createWorktreeError}
              </p>
            )}
          </div>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={isCreatingWorktree} />}>{tc('cancel')}</DialogClose>
            <Button disabled={!worktreeOwner.enabled || !worktreeNameValue.trim() || !branchNameValue.trim() || isCreatingWorktree} onClick={() => void createWorktree()}>
              {isCreatingWorktree ? t('creating_worktree') : t('create_worktree')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {hasBeenExpanded && (
        <div className={cn(!isExpanded && 'hidden')}>
          <WorkspaceChats
            workspaceId={ws.id}
            runtimeUrl={runtimeUrl}
            isRemote={false}
            isAuthenticated={isAuthenticated}
            isExpanded={isExpanded}
            shownChatKeys={shownChatKeys}
            isChatRoute={isChatRoute}
            onOpenChat={onOpenChat}
            onOpenChatInSplit={onOpenChatInSplit}
            onRenameChat={onRenameChat}
            onPinChat={onPinChat}
            onArchiveChat={onArchiveChat}
            onForkChat={onForkChat}
          />
        </div>
      )}
    </SidebarMenuItem>
  );
});

type RemoteWorkspaceRowProps = {
  workspace: RemoteWorkspaceWithStatus;
  isAvailable: boolean;
  isExpanded: boolean;
  isPinned: boolean;
  runtimeUrl: string | null;
  isAuthenticated: boolean;
  shownChatKeys: ReadonlySet<string>;
  isChatRoute: boolean;
  onToggleExpand: () => void;
  onTogglePinned: () => void;
  onEdit: (patch: WorkspaceEditPatch) => Promise<void>;
  onRemove: () => Promise<void>;
  onNewChatInWorkspace: (workspaceId: string) => void;
  onOpenChat: (workspaceId: string, chatId: string) => void;
  onOpenChatInSplit?: (workspaceId: string, chatId: string) => void;
  onRenameChat: (workspaceId: string, chatId: string, title: string) => void;
  onPinChat: (workspaceId: string, chatId: string, pinned: boolean) => void;
  onArchiveChat: (workspaceId: string, chatId: string) => void;
  onForkChat?: (workspaceId: string, chatId: string) => void;
};

function RemoteWorkspaceRow({
  workspace,
  isAvailable,
  isExpanded,
  isPinned,
  runtimeUrl,
  isAuthenticated,
  shownChatKeys,
  isChatRoute,
  onToggleExpand,
  onTogglePinned,
  onEdit,
  onRemove,
  onNewChatInWorkspace,
  onOpenChat,
  onOpenChatInSplit,
  onRenameChat,
  onPinChat,
  onArchiveChat,
  onForkChat,
}: RemoteWorkspaceRowProps) {
  const { t, tc, te } = useSidebarTranslation();
  const router = useRouter();
  const queryClient = useQueryClient();
  const fullScreen = useActiveChatStore((state) => (
    showsFullScreenMark(isChatRoute, state.fullScreenWorkspaceIds, workspace.id)
  ));
  const { activeSpace } = useActiveSpace();
  const worktreeOwner = useSpaceActionOwner(['worktree', workspace.id], isAuthenticated && isAvailable && activeSpace.workspaceIds.includes(workspace.id));
  const [hasBeenExpanded, setHasBeenExpanded] = useState(isExpanded);
  const [editOpen, setEditOpen] = useState(false);
  const [rowMenuOpen, setRowMenuOpen] = useState(false);
  const [worktreeOpen, setWorktreeOpen] = useState(false);
  const [worktreeName, setWorktreeName] = useState('');
  const [branchName, setBranchName] = useState('');
  const [isBranchNameEditing, setIsBranchNameEditing] = useState(false);
  const [isBranchNameCustomized, setIsBranchNameCustomized] = useState(false);
  const [worktreeLocation, setWorktreeLocation] = useState('');
  const [isWorktreeLocationEditing, setIsWorktreeLocationEditing] = useState(false);
  const [isCreatingWorktree, setIsCreatingWorktree] = useState(false);
  const [createWorktreeError, setCreateWorktreeError] = useState<string | null>(null);
  useEffect(() => {
    setWorktreeOpen(false);
    setIsCreatingWorktree(false);
    setCreateWorktreeError(null);
  }, [worktreeOwner.key, worktreeOwner.enabled]);
  const branchNameInputRef = useRef<HTMLInputElement>(null);
  const worktreeLocationInputRef = useRef<HTMLInputElement>(null);
  const worktreeNameValue = normalizeWorktreeDialogText(worktreeName);
  const branchNameValue = normalizeWorktreeDialogText(branchName);
  const worktreeLocationValue = normalizeWorktreeDialogText(worktreeLocation);
  const createWorktreeErrorId = `remote-worktree-create-error-${workspace.id}`;
  const isGitWorktree = Boolean(workspace.worktree || workspace.gitIdentity?.isWorktree);
  const worktreeTooltip = workspace.worktree
    ? t('worktree_tooltip', {
        branch: workspace.worktree.branch,
        source: workspace.worktree.sourceWorkspaceRoot,
      })
    : t('git_worktree_tooltip');
  const defaultWorktreeLocationPreview = t('worktree_location_hint', {
    name: worktreeNameValue.trim()
      ? safeWorktreePathSegment(worktreeNameValue.trim())
      : '…',
  });

  useEffect(() => {
    if (isExpanded) setHasBeenExpanded(true);
  }, [isExpanded]);

  const handleWorktreeOpenChange = useCallback((open: boolean) => {
    if (!open && isCreatingWorktree) return;
    setWorktreeOpen(open);
    if (!open) setCreateWorktreeError(null);
  }, [isCreatingWorktree]);

  const createWorktree = async () => {
    const branch = branchNameValue.trim();
    const workspaceName = worktreeNameValue.trim();
    const location = worktreeLocationValue.trim();
    if (!workspaceName || !branch || !isAvailable) return;
    const lease = worktreeOwner.tryCapture();
    if (!lease) return;
    setCreateWorktreeError(null);
    setIsCreatingWorktree(true);
    const creation = await settle(() => getElectronAPI().createWorktreeWorkspace(workspace.id, {
      workspaceName,
      branchName: branch,
      ...(location ? { location } : {}),
    }, lease.owner));
    if (!creation.ok) {
      if (lease.isCurrent()) {
        setCreateWorktreeError(messageFromElectronError(creation.error, t('failed_create_worktree'), te));
        setIsCreatingWorktree(false);
      }
      return;
    }
    const created = creation.value;

    await settleWorktreePostCommitEffects([
      { label: 'closing creation dialog', run: () => setWorktreeOpen(false) },
      {
        label: 'clearing reused workspace Git cache',
        run: () => clearGitWorkspace(queryClient, created.id),
      },
      {
        label: 'expanding created workspace',
        run: () => useSidebarUiStore.getState().expandWorkspace(created.id),
      },
      {
        label: 'invalidating source workspace Git cache',
        run: () => invalidateGitWorkspace(queryClient,
          workspace.id,
        ),
      },
      {
        label: 'refreshing remote workspace lists',
        run: () => Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
          queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() }),
        ]).then(() => undefined),
      },
      {
        label: 'opening created workspace',
        run: () => router.navigate({
          to: '/workspace/$workspaceId/chat/new',
          params: { workspaceId: created.id },
        }),
      },
    ], (label, error) => warnAfterCommittedWorktreeMutation('creation', label, error), lease.isCurrent);
    if (lease.isCurrent()) setIsCreatingWorktree(false);
  };

  const workspaceMenuEntries: ActionMenuEntry[] = [
    {
      type: 'item',
      id: 'remote-workspace-pin',
      label: isPinned ? t('unpin_workspace') : t('pin_workspace'),
      icon: Pin,
      onSelect: onTogglePinned,
    },
    {
      type: 'item',
      id: 'remote-workspace-create-worktree',
      label: t('create_worktree'),
      icon: SplitIcon,
      enabled: worktreeOwner.enabled,
      onSelect: () => {
        // Named after the main project (`cairnly-grizzly`); the user can rename.
        const labels = knownWorkspaceLabels(queryClient);
        const name = suggestWorktreeName(mainProjectName(workspace, (id) => labels.get(id)), labels.values());
        setCreateWorktreeError(null);
        setWorktreeName(name);
        setBranchName(worktreeBranchNameFromWorkspaceName(name));
        setIsBranchNameEditing(false);
        setIsBranchNameCustomized(false);
        setWorktreeLocation('');
        setIsWorktreeLocationEditing(false);
        setWorktreeOpen(true);
      },
    },
    {
      type: 'item',
      id: 'remote-workspace-edit',
      label: t('edit_workspace'),
      icon: Pencil,
      onSelect: () => setEditOpen(true),
    },
    { type: 'separator' },
    {
      type: 'item',
      id: 'remote-workspace-remove',
      label: t('remove'),
      icon: Trash2,
      destructive: true,
      onSelect: () => { void onRemove(); },
    },
  ];

  return (
    <SidebarMenuItem data-remote-workspace={workspace.id}>
      <ActionContextMenu entries={workspaceMenuEntries} onOpenChange={setRowMenuOpen}>
        <div className="group/workspace-row relative">
        <SidebarRowHoverCard
          label={workspace.label}
          openDelay={WORKSPACE_HOVER_OPEN_DELAY_MS}
          suppressed={rowMenuOpen || editOpen || worktreeOpen}
          contentClassName={WORKSPACE_HOVER_CARD_CLASS}
          renderContent={() => (
            <WorkspaceHoverCardBody
              workspaceId={workspace.id}
              label={workspace.label}
              location={`${workspace.host}:${workspace.remoteRoot}`}
              appearance={workspace.appearance}
              runtimeUrl={runtimeUrl}
              isRemote
              isAvailable={isAvailable}
              isWorktree={isGitWorktree}
              gitIdentity={workspace.gitIdentity}
              canLoadChats={isAvailable && isAuthenticated && Boolean(runtimeUrl)}
              pinned={isPinned}
              onTogglePinned={onTogglePinned}
              onOpenSettings={() => setEditOpen(true)}
            />
          )}
        >
        <SidebarMenuButton
          size="sm"
          onClick={onToggleExpand}
          aria-expanded={isExpanded}
          tooltip={workspace.label}
          className={cn(
            'h-8 gap-2.5 rounded-md text-sm font-medium text-sidebar-foreground/90 hover:bg-hover [&>svg]:size-4',
            isAvailable ? cn('group-hover/workspace-row:bg-hover', SIDEBAR_WORKSPACE_ROW_ACTIONS_GUTTER) : 'cursor-default pr-7 text-sidebar-muted-foreground hover:bg-transparent hover:text-sidebar-muted-foreground aria-disabled:opacity-100',
          )}
        >
          <WorkspaceIcon
            appearance={workspace.appearance}
            expanded={isExpanded}
            muted={!isAvailable}
          />
          <span className="truncate">{workspace.label}</span>
          {isGitWorktree && <WorkspaceWorktreeMark label={worktreeTooltip} />}
          {fullScreen && <WorkspaceFullScreenMark />}
          {isPinned && <Pin className="ml-1 size-3 shrink-0 text-primary/70" />}
        </SidebarMenuButton>
        </SidebarRowHoverCard>
        <ChevronDown
          aria-hidden
          data-workspace-chevron
          // T3's folder chevron: it turns when the folder closes and gives way
          // to the row's actions on hover.
          className={cn(
            'pointer-events-none absolute right-2.5 top-1/2 size-3 -translate-y-1/2 text-sidebar-muted-foreground transition-[opacity,rotate] group-focus-within/menu-item:opacity-0 group-hover/menu-item:opacity-0 group-data-[collapsible=icon]:hidden',
            !isExpanded && '-rotate-90',
          )}
        />
        <div
          data-sidebar="menu-action"
          className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 transition-opacity group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100 group-data-[collapsible=icon]:hidden md:opacity-0"
        >
          {isAvailable && (
            <Button
              variant="ghost"
              size="icon"
              className={SIDEBAR_ROW_ACTION_CLASS}
              onClick={() => onNewChatInWorkspace(workspace.id)}
              title={t('new_chat_in_workspace')}
              aria-label={t('new_chat_in_workspace')}
            >
              <Plus className="h-3.5 w-3.5" />
            </Button>
          )}
          <ActionDropdownMenu
            entries={workspaceMenuEntries}
            onOpenChange={setRowMenuOpen}
            trigger={(
              <Button
                variant="ghost"
                size="icon"
                className={SIDEBAR_ROW_ACTION_CLASS}
                title={t('workspace_options')}
                aria-label={t('workspace_options')}
              >
                <Ellipsis className="h-3.5 w-3.5" />
              </Button>
            )}
          />
        </div>
        </div>
      </ActionContextMenu>

      <WorkspaceSettingsDialog
        workspace={{
          label: workspace.label,
          appearance: workspace.appearance,
          location: `${workspace.host}:${workspace.remoteRoot}`,
        }}
        open={editOpen}
        onOpenChange={setEditOpen}
        onSave={onEdit}
      />

      <Dialog open={worktreeOpen} onOpenChange={handleWorktreeOpenChange}>
        <DialogContent
          className="max-w-md"
          onEscapeKeyDown={(event) => {
            if (!isBranchNameEditing && !isWorktreeLocationEditing) return;
            event.preventDefault();
            setIsBranchNameEditing(false);
            setIsWorktreeLocationEditing(false);
          }}
        >
          <DialogHeader className="space-y-2.5">
            <DialogTitle>{t('create_worktree')}</DialogTitle>
            <DialogDescription>{t('create_worktree_desc')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <label className="block min-w-0 text-xs font-medium">
              {t('worktree_workspace_name')}
              <Input
                value={worktreeNameValue}
                onChange={(event) => {
                  const nextName = event.target.value;
                  setCreateWorktreeError(null);
                  setWorktreeName(nextName);
                  setBranchName((current) => worktreeBranchNameAfterWorkspaceNameChange(
                    nextName,
                    normalizeWorktreeDialogText(current),
                    isBranchNameCustomized,
                  ));
                }}
                className="mt-1"
                aria-invalid={Boolean(createWorktreeError)}
                aria-describedby={createWorktreeError ? createWorktreeErrorId : undefined}
                autoFocus
              />
            </label>
            <div className={cn(
              'grid text-xs',
              isBranchNameEditing || isWorktreeLocationEditing
                ? 'grid-cols-1 gap-2.5'
                : 'grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] gap-4',
            )}>
              <div className="flex min-w-0 items-center gap-1.5">
                <label className="shrink-0 font-medium" htmlFor={`remote-worktree-branch-${workspace.id}`}>
                  {t('worktree_branch')}:
                </label>
                {isBranchNameEditing ? (
                  <Input
                    ref={branchNameInputRef}
                    id={`remote-worktree-branch-${workspace.id}`}
                    value={branchNameValue}
                    onChange={(event) => {
                      setCreateWorktreeError(null);
                      setBranchName(event.target.value);
                      setIsBranchNameCustomized(true);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setIsBranchNameEditing(false);
                    }}
                    className="h-7 min-w-0 px-2 text-xs"
                    aria-invalid={Boolean(createWorktreeError)}
                    aria-describedby={createWorktreeError ? createWorktreeErrorId : undefined}
                  />
                ) : (
                  <span className="min-w-0 flex-1 truncate text-muted-foreground" title={branchNameValue}>
                    {branchNameValue || '…'}
                  </span>
                )}
                <Button
                  type="button"
                  variant="link"
                  className="h-auto shrink-0 p-0 text-xs"
                  aria-label={`${isBranchNameEditing ? tc('done') : tc('edit')}: ${t('worktree_branch')}`}
                  onClick={() => {
                    setIsBranchNameEditing((editingBranch) => !editingBranch);
                    if (!isBranchNameEditing) {
                      setIsWorktreeLocationEditing(false);
                      requestAnimationFrame(() => branchNameInputRef.current?.focus());
                    }
                  }}
                >
                  {isBranchNameEditing ? tc('done') : tc('edit')}
                </Button>
              </div>
              <div className="flex min-w-0 items-center gap-1.5">
                <label className="shrink-0 font-medium" htmlFor={`remote-worktree-location-${workspace.id}`}>
                  {t('worktree_location')}:
                </label>
                {isWorktreeLocationEditing ? (
                  <Input
                    ref={worktreeLocationInputRef}
                    id={`remote-worktree-location-${workspace.id}`}
                    value={worktreeLocationValue}
                    placeholder={defaultWorktreeLocationPreview}
                    onChange={(event) => {
                      setCreateWorktreeError(null);
                      setWorktreeLocation(event.target.value);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') setIsWorktreeLocationEditing(false);
                    }}
                    className="h-7 min-w-0 px-2 text-xs"
                    aria-invalid={Boolean(createWorktreeError)}
                    aria-describedby={createWorktreeError ? createWorktreeErrorId : undefined}
                  />
                ) : (
                  <span
                    className="min-w-0 flex-1 truncate text-muted-foreground"
                    title={worktreeLocationValue.trim() || defaultWorktreeLocationPreview}
                  >
                    {worktreeLocationValue.trim() || defaultWorktreeLocationPreview}
                  </span>
                )}
                <Button
                  type="button"
                  variant="link"
                  className="h-auto shrink-0 p-0 text-xs"
                  aria-label={`${isWorktreeLocationEditing ? tc('done') : tc('edit')}: ${t('worktree_location')}`}
                  onClick={() => {
                    setIsWorktreeLocationEditing((editingLocation) => !editingLocation);
                    if (!isWorktreeLocationEditing) {
                      setIsBranchNameEditing(false);
                      requestAnimationFrame(() => worktreeLocationInputRef.current?.focus());
                    }
                  }}
                >
                  {isWorktreeLocationEditing ? tc('done') : tc('edit')}
                </Button>
              </div>
            </div>
            {createWorktreeError && (
              <p id={createWorktreeErrorId} role="alert" className="text-sm text-destructive">
                {createWorktreeError}
              </p>
            )}
          </div>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" disabled={isCreatingWorktree} />}>{tc('cancel')}</DialogClose>
            <Button
              disabled={!worktreeOwner.enabled || !worktreeNameValue.trim() || !branchNameValue.trim() || isCreatingWorktree}
              onClick={() => void createWorktree()}
            >
              {isCreatingWorktree ? t('creating_worktree') : t('create_worktree')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {hasBeenExpanded && (
        <div className={cn(!isExpanded && 'hidden')}>
              <WorkspaceChats
                workspaceId={workspace.id}
                runtimeUrl={runtimeUrl}
                isRemote
                isAuthenticated={isAuthenticated}
                isExpanded={isExpanded}
                shownChatKeys={shownChatKeys}
            isChatRoute={isChatRoute}
            onOpenChat={onOpenChat}
            onOpenChatInSplit={onOpenChatInSplit}
            onRenameChat={onRenameChat}
            onPinChat={onPinChat}
            onArchiveChat={onArchiveChat}
            onForkChat={onForkChat}
          />
        </div>
      )}
    </SidebarMenuItem>
  );
}

// ── Chats under a workspace ──────────────────────────────────────────────────

type WorkspaceChatsProps = {
  workspaceId: string;
  runtimeUrl: string | null;
  isRemote: boolean;
  isAuthenticated: boolean;
  isExpanded: boolean;
  /** Every workspace/chat key currently open in some pane. */
  shownChatKeys: ReadonlySet<string>;
  /** Chat rows only highlight while chats are on screen (see SidebarProps). */
  isChatRoute: boolean;
  onOpenChat: (workspaceId: string, chatId: string) => void;
  onOpenChatInSplit?: (workspaceId: string, chatId: string) => void;
  onRenameChat: (workspaceId: string, chatId: string, title: string) => void;
  onPinChat: (workspaceId: string, chatId: string, pinned: boolean) => void;
  onArchiveChat: (workspaceId: string, chatId: string) => void;
  onForkChat?: (workspaceId: string, chatId: string) => void;
};

function WorkspaceChats({
  workspaceId,
  runtimeUrl,
  isRemote,
  isAuthenticated,
  isExpanded,
  shownChatKeys,
  isChatRoute,
  onOpenChat,
  onOpenChatInSplit,
  onRenameChat,
  onPinChat,
  onArchiveChat,
  onForkChat,
}: WorkspaceChatsProps) {
  const { t, tc } = useSidebarTranslation();
  const rowActions = useChatRowActions({
    onOpenChat, onOpenChatInSplit, onRenameChat, onPinChat, onArchiveChat, onForkChat,
  });
  // The left inset holds the attention gutter each row draws to its left.
  const listClassName = 'mr-0! pr-0!';
  const {
    data,
    isLoading: loading,
    isConnected,
    readOnly,
    isError,
    isFetching,
    refetch,
    loadMore,
    hasMore,
    isFetchingMore,
  } = useWorkspaceChats(
    runtimeUrl,
    workspaceId,
    workspaceId ?? '',
    isExpanded && isAuthenticated && !!runtimeUrl,
    isRemote,
  );

  const chats = useMemo(() => {
    if (!data) return [];
    const pinned = (data.pinnedChats ?? []).map((c) => ({ ...c, pinned: true }));
    const recent = (data.recentChats ?? []).map((c) => ({ ...c, pinned: false }));
    return [...pinned, ...recent];
  }, [data]);
  // Load ahead the chats likely opened next: unread, or waiting on the reader.
  const inboxFlags = useChatInboxFlags(chats.map((chat) => ({
    workspaceId: workspaceId ?? '',
    chatId: chat.chat_id,
    hasPendingPlan: Boolean(chat.pending_plan_slug),
    backgroundTaskCount: chat.background_task_count ?? 0,
  })));
  useAttentionChatPrefetch(
    isExpanded && workspaceId ? chats.map((chat) => ({ workspaceId, chatId: chat.chat_id, runtimeUrl })) : [],
    (rowWorkspaceId, chatId) => inboxFlags(rowWorkspaceId, chatId).needsYou,
  );

  // Keep the lightweight query observer mounted so re-expanding can reuse its
  // cached result immediately, but do not retain every chat row (and its
  // streaming/approval/unread/focus subscriptions) while the workspace is
  // collapsed. A user who has opened many workspaces otherwise accumulates a
  // large hidden reactive tree for the lifetime of the sidebar.
  if (!isExpanded) return null;

  if (loading && chats.length === 0) {
    return (
      <SidebarMenuSub className={listClassName}>
        {[1, 2].map((i) => (
          <SidebarMenuSubItem key={i}>
            <Skeleton className="h-6 w-full" />
          </SidebarMenuSubItem>
        ))}
      </SidebarMenuSub>
    );
  }

  const status = !isConnected
    ? t(data ? 'chats_saved' : 'chats_connect_to_load')
    : isError ? t(data ? 'chats_refresh_failed' : 'chats_load_failed')
      : readOnly && isFetching ? t('chats_refreshing') : null;

  const renderChat = (chat: (typeof chats)[number]) => {
    // Highlight the chat every pane shows, not just the focused pane's:
    // split panes show several chats at once, while a full-screen
    // workspace shows one chat tab at a time.
    const isActive = shouldHighlightChatRow(
      isChatRoute,
      shownChatKeys,
      workspaceId,
      chat.chat_id,
    );
    return (
      <ChatSubItem
        key={chat.chat_id}
        workspaceId={workspaceId}
        chatId={chat.chat_id}
        title={chat.title ?? 'New chat'}
            pinned={chat.pinned}
            hasPendingPlan={Boolean(chat.pending_plan_slug)}
            updatedAt={chat.updated_at}
            runtimeUrl={runtimeUrl}
            summary={chat}
            isActive={isActive}
            readOnly={readOnly}
            actions={rowActions}
          />
    );
  };

  return (
    <SidebarMenuSub className={listClassName}>
      {status && <SidebarMenuSubItem>
        <p role="status" className="px-2 py-1 text-xs text-sidebar-muted-foreground">{status}</p>
        {isConnected && isError && <SidebarMenuSubButton size="sm"
          render={
            <button type="button" disabled={isFetching} aria-label={t('chats_retry')}
              onClick={() => { if (isConnected && !isFetching) void refetch(); }} />
          }
        >
          {isFetching && <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" />}
          {isFetching ? tc('loading') : t('space_connection_retry')}
        </SidebarMenuSubButton>}
      </SidebarMenuSubItem>}
      {chats.length === 0 && !status && <SidebarMenuSubItem>
        <span className="px-2 py-1 text-xs text-sidebar-muted-foreground">{t('no_chats_yet')}</span>
      </SidebarMenuSubItem>}
      {/* Runs sit beside ordinary chats rather than inside a group of their
          own. Each run is a chat, so it gets a chat's row; the icon says how
          it went and opening it says the rest. */}
      {chats.map((chat) => renderChat(chat))}
      {hasMore && (
        <SidebarMenuSubItem>
          <button
            type="button"
            onClick={() => loadMore()}
            disabled={isFetchingMore}
            className={cn(
              'flex h-7 w-full items-center justify-center gap-1.5 rounded-md px-2 text-xs text-sidebar-muted-foreground',
              'hover:bg-hover hover:text-sidebar-foreground disabled:opacity-50',
            )}
          >
            {isFetchingMore ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ChevronDown aria-hidden className="h-3.5 w-3.5" />}
            {isFetchingMore ? tc('loading') : t('show_more')}
          </button>
        </SidebarMenuSubItem>
      )}
    </SidebarMenuSub>
  );
}

/** Rows the flat list shows at first, and adds per "Show more". */
const FLAT_CHAT_PAGE = 30;
/** No tree indentation: the rows line up with the sidebar's other rows. */
const FLAT_CHAT_LIST_CLASS = 'mx-2 gap-0.5 px-0';

/**
 * The Projects section ungrouped: every reachable project's chats in one list,
 * pinned first and then by the Projects sort, each row naming its project.
 * Each runtime sends its first `limit` chats across its projects, so the merged
 * list is exact for that many rows; "Show more" asks every runtime for more.
 */
function FlatChatList({
  groupBy,
  sources,
  projectLabels,
  projectBranches,
  projectAppearances,
  sortMode,
  isAuthenticated,
  shownChatKeys,
  isChatRoute,
  onOpenChat,
  onOpenChatInSplit,
  onRenameChat,
  onPinChat,
  onSetChatDone,
  onArchiveChat,
  onForkChat,
}: {
  /** 'shelf' is the inbox, shelved by what needs you. 'task' lists scheduled
   *  runs only, folded under the task that made them. */
  groupBy: 'shelf' | 'task';
  sources: CrossProjectChatSource[];
  projectLabels: ReadonlyMap<string, string>;
  /** Each project's branch, for the rows' third line. */
  projectBranches: ReadonlyMap<string, string>;
  /** Each project's chosen icon and color, beside its name on the rows' first line. */
  projectAppearances: ReadonlyMap<string, WorkspaceAppearance>;
  sortMode: SidebarWorkspaceSortMode;
  isAuthenticated: boolean;
  shownChatKeys: ReadonlySet<string>;
  isChatRoute: boolean;
  onOpenChat: (workspaceId: string, chatId: string) => void;
  onOpenChatInSplit?: (workspaceId: string, chatId: string) => void;
  onRenameChat: (workspaceId: string, chatId: string, title: string) => void;
  onPinChat: (workspaceId: string, chatId: string, pinned: boolean) => void;
  onSetChatDone?: (workspaceId: string, chatId: string, done: boolean) => void;
  onArchiveChat: (workspaceId: string, chatId: string) => void;
  onForkChat?: (workspaceId: string, chatId: string) => void;
}) {
  const { t, tc } = useSidebarTranslation();
  const [limit, setLimit] = useState(FLAT_CHAT_PAGE);
  const doneExpanded = useSidebarUiStore((state) => state.doneShelfExpanded);
  const setDoneExpanded = useSidebarUiStore((state) => state.setDoneShelfExpanded);
  const [snoozedExpanded, setSnoozedExpanded] = useState(false);
  // Rows slide between shelves (Working to Done, say) and fade in or out
  // rather than jumping; auto-animate honours reduced motion on its own.
  const [inboxRef] = useAutoAnimate<HTMLUListElement>({ duration: 180, easing: 'ease-out' });
  const { until: snoozeUntil, now: snoozeNow } = useActiveChatSnoozes();
  const snoozeChat = useChatSnoozeStore((state) => state.snooze);
  const wakeChat = useChatSnoozeStore((state) => state.wake);
  const rowActions = useChatRowActions({
    onOpenChat, onOpenChatInSplit, onRenameChat, onPinChat, onSetChatDone, onArchiveChat, onForkChat,
    onSnoozeChat: (workspaceId, chatId, choice) => {
      const key = chatSnoozeKey(workspaceId, chatId);
      if (choice === 'wake') wakeChat(key);
      else snoozeChat(key, snoozeEnd(choice, new Date()));
    },
  });
  const results = useCrossProjectChats(sources, limit, sortMode, isAuthenticated);

  const merged = sortChatsForSidebar(
    sources.flatMap((source, index) => (results[index]?.data?.chats ?? []).flatMap((chat) => {
      const workspaceId = chat.workspace_id;
      const label = workspaceId ? projectLabels.get(workspaceId) : undefined;
      if (!workspaceId || label === undefined) return [];
      return [{ chat, pinned: chat.is_pinned, workspaceId, label, runtimeUrl: source.runtimeUrl,
        readOnly: !isAuthenticated || !results[index]?.isSuccess || Boolean(results[index]?.isPlaceholderData) }];
    })),
    sortMode,
  );
  const rows = merged.slice(0, limit);
  const hasMore = merged.length > limit || results.some((result) => result.data?.hasMore);
  const fetchingMore = results.some((result) => result.isFetching && result.isPlaceholderData);

  // The inbox: what needs the user, what runs, pins, the rest, then Done.
  const inboxFlags = useChatInboxFlags(rows.map(({ chat, workspaceId }) => ({
    workspaceId,
    chatId: chat.chat_id,
    hasPendingPlan: Boolean(chat.pending_plan_slug),
    backgroundTaskCount: chat.background_task_count ?? 0,
  })));
  // Load ahead the chats likely opened next: unread, or waiting on the reader.
  useAttentionChatPrefetch(
    rows.map(({ chat, workspaceId, runtimeUrl }) => ({ workspaceId, chatId: chat.chat_id, runtimeUrl })),
    (workspaceId, chatId) => inboxFlags(workspaceId, chatId).needsYou,
  );
  const shelves = groupIntoShelves(rows, ({ chat, pinned, workspaceId }) => inboxShelfFor({
    ...inboxFlags(workspaceId, chat.chat_id),
    pinned,
    done: isChatDone(chat),
    snoozed: isSnoozed(snoozeUntil, chatSnoozeKey(workspaceId, chat.chat_id), snoozeNow),
  }));
  const shelfOpen = (shelf: InboxShelf) => (shelf === 'done' ? doneExpanded : shelf === 'snoozed' ? snoozedExpanded : true);
  const visible = shelves.flatMap(({ shelf, rows: shelfRows }) => (shelfOpen(shelf) ? shelfRows : []));
  const jumpable = visible.slice(0, 9);
  const showJumpHints = useSidebarJumpKeys(jumpable.length, (index) => {
    const row = jumpable[index];
    if (row) onOpenChat(row.workspaceId, row.chat.chat_id);
  }, rows.length > 0);
  const jumpIndexByKey = new Map(jumpable.map((row, index) => [`${row.workspaceId}:${row.chat.chat_id}`, index]));
  // A list with nothing but recent chats needs no shelf headings.
  const showShelfHeadings = shelves.some(({ shelf }) => shelf !== 'recent');
  const hasDoneShelf = shelves.some(({ shelf }) => shelf === 'done');

  if (rows.length === 0) {
    const loading = isAuthenticated && results.some((result) => result.isLoading);
    return (
      <SidebarMenuSub className={FLAT_CHAT_LIST_CLASS}>
        {loading ? (
          [1, 2, 3].map((i) => (
            <SidebarMenuSubItem key={i}>
              <SidebarChatRowSkeleton />
            </SidebarMenuSubItem>
          ))
        ) : (
          <SidebarMenuSubItem>
            <span className="px-2.5 py-1 text-xs text-sidebar-muted-foreground">{t('no_chats_yet')}</span>
          </SidebarMenuSubItem>
        )}
      </SidebarMenuSub>
    );
  }

  // Scheduled runs only, flat. The folding this started as is gone: a run is
  // found by when it ran, and a fold put that a click away behind a task name
  // the row already carries.
  const scheduledRows = rows.filter((row) => parseScheduledChatTitle(row.chat.title ?? '') !== null);
  const loadingFirstPage = isAuthenticated && results.some((result) => result.isLoading);

  // One row, rendered the same way whichever grouping asked for it. `shelf`
  // is the inbox's own idea of a row's state and has no meaning when the
  // rows are grouped by task, so it is optional.
  const renderRow = (
    { chat, pinned, workspaceId, label, runtimeUrl, readOnly }: (typeof rows)[number],
    shelf?: InboxShelf,
  ) => {
    const jumpIndex = jumpIndexByKey.get(`${workspaceId}:${chat.chat_id}`);
    return (
      <ChatSubItem
        key={`${workspaceId}:${chat.chat_id}`}
        workspaceId={workspaceId}
        chatId={chat.chat_id}
        title={chat.title ?? 'New chat'}
        projectLabel={label}
        branch={projectBranches.get(workspaceId) ?? null}
        projectAppearance={projectAppearances.get(workspaceId) ?? null}
        pinned={pinned}
        done={shelf === 'done'}
        snoozed={shelf === 'snoozed'}
        jumpHint={showJumpHints && jumpIndex !== undefined ? jumpHintLabel(jumpIndex) : null}
        hasPendingPlan={Boolean(chat.pending_plan_slug)}
        updatedAt={chat.updated_at}
        runtimeUrl={runtimeUrl}
        readOnly={readOnly}
        summary={chat}
        isActive={shouldHighlightChatRow(isChatRoute, shownChatKeys, workspaceId, chat.chat_id)}
        actions={rowActions}
      />
    );
  };

  if (groupBy === 'task') {
    return (
      <SidebarMenuSub ref={inboxRef} className={FLAT_CHAT_LIST_CLASS} data-flat-chat-list data-scheduled-list>
        {scheduledRows.length === 0 && !loadingFirstPage && (
          <SidebarMenuSubItem>
            <span className="px-2.5 py-1 text-xs text-sidebar-muted-foreground">{t('scheduled_group_empty')}</span>
          </SidebarMenuSubItem>
        )}
        {scheduledRows.map((row) => renderRow(row))}
        {hasMore && (
          <SidebarMenuSubItem>
            <button
              type="button"
              onClick={() => setLimit((count) => count + FLAT_CHAT_PAGE)}
              disabled={fetchingMore}
              className={cn(
                'flex h-7 w-full items-center justify-center gap-1.5 rounded-md px-2 text-xs text-sidebar-muted-foreground',
                'hover:bg-hover hover:text-sidebar-foreground disabled:opacity-50',
              )}
            >
              {fetchingMore ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ChevronDown aria-hidden className="h-3.5 w-3.5" />}
              {fetchingMore ? tc('loading') : t('show_more')}
            </button>
          </SidebarMenuSubItem>
        )}
      </SidebarMenuSub>
    );
  }

  return (
    <SidebarMenuSub ref={inboxRef} className={FLAT_CHAT_LIST_CLASS} data-flat-chat-list data-inbox>
      {shelves.map(({ shelf, rows: shelfRows }) => (
        <Fragment key={shelf}>
          {(showShelfHeadings || shelf === 'done' || shelf === 'snoozed') && (
            <InboxShelfHeading
              shelf={shelf}
              count={shelfRows.length}
              expanded={shelfOpen(shelf)}
              stackedOnDone={shelf === 'snoozed' && hasDoneShelf}
              onToggle={shelf === 'done'
                ? () => setDoneExpanded(!doneExpanded)
                : shelf === 'snoozed' ? () => setSnoozedExpanded((open) => !open) : undefined}
            />
          )}
          {shelfOpen(shelf) && shelfRows.map((row) => renderRow(row, shelf))}
        </Fragment>
      ))}
      {hasMore && (
        <SidebarMenuSubItem>
          <button
            type="button"
            onClick={() => setLimit((count) => count + FLAT_CHAT_PAGE)}
            disabled={fetchingMore}
            className={cn(
              'flex h-7 w-full items-center justify-center gap-1.5 rounded-md px-2 text-xs text-sidebar-muted-foreground',
              'hover:bg-hover hover:text-sidebar-foreground disabled:opacity-50',
            )}
          >
            {fetchingMore ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ChevronDown aria-hidden className="h-3.5 w-3.5" />}
            {fetchingMore ? tc('loading') : t('show_more')}
          </button>
        </SidebarMenuSubItem>
      )}
    </SidebarMenuSub>
  );
}

const INBOX_SHELF_LABEL_KEYS: Record<InboxShelf, string> = {
  'needs-you': 'inbox_needs_you',
  working: 'inbox_working',
  pinned: 'inbox_pinned',
  recent: 'inbox_recent',
  snoozed: 'inbox_snoozed',
  done: 'inbox_done',
};

/**
 * A shelf's quiet heading with its count. Snoozed and Settled are closed shelves
 * and read as T3 Code's do, "Settled (143)", opening and closing on a click.
 */
function InboxShelfHeading({
  shelf,
  count,
  expanded,
  stackedOnDone = false,
  onToggle,
}: {
  shelf: InboxShelf;
  count: number;
  expanded: boolean;
  /** Snoozed's heading sits on Settled's, both pinned to the bottom, rather than under it. */
  stackedOnDone?: boolean;
  onToggle?: () => void;
}) {
  const { t } = useSidebarTranslation();
  const label = t(INBOX_SHELF_LABEL_KEYS[shelf]);
  // T3's new design: the count is a muted trailing number, open or folded,
  // so a shelf heading reads the same either way.
  const content = onToggle ? (
    <>
      <span className="min-w-0 truncate" data-inbox-shelf-label>{label}</span>
      <span className="ml-auto font-normal tabular-nums">{count}</span>
      <ChevronRight aria-hidden className={cn('size-3 shrink-0 transition-transform', expanded && 'rotate-90')} />
    </>
  ) : (
    <>
      <span className={cn('min-w-0 truncate', shelf === 'needs-you' && 'text-warning-foreground')}>{label}</span>
      <span className="ml-auto flex items-center gap-1 font-normal tabular-nums">{count}</span>
    </>
  );
  const className = 'flex h-7 w-full items-center gap-2 px-2.5 pt-2 text-xs font-medium text-sidebar-muted-foreground';
  return (
    <SidebarMenuSubItem
      data-inbox-shelf={shelf}
      // Snoozed and Settled stay at the bottom of the sidebar while the list
      // above scrolls, as T3 Code's footer does, until their rows scroll into place.
      className={onToggle ? cn('sticky z-10 bg-sidebar', stackedOnDone ? 'bottom-7' : 'bottom-0') : undefined}
    >
      {onToggle ? (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          className={cn(className, 'rounded-md hover:text-sidebar-foreground')}
        >
          {content}
        </button>
      ) : (
        <div role="heading" aria-level={3} className={className}>{content}</div>
      )}
    </SidebarMenuSubItem>
  );
}

type ChatSubItemProps = {
  workspaceId: string;
  chatId: string;
  title: string;
  /**
   * The project, for rows outside their project's tree (the flat list): the
   * row takes a second line for it, under the title.
   */
  projectLabel?: string;
  /** The project's branch, on the row's third line. */
  branch?: string | null;
  /** The project's icon and color, beside its name. */
  projectAppearance?: WorkspaceAppearance | null;
  pinned: boolean;
  /** On the inbox's Done shelf. */
  done?: boolean;
  /** On the inbox's Snoozed shelf. */
  snoozed?: boolean;
  /** The ⌘1–9 key shown while ⌘ is held, in place of the time. */
  jumpHint?: string | null;
  hasPendingPlan: boolean;
  updatedAt?: string | null;
  /** Set for a scheduled run row: replaces the title with how the run went,
   *  since the row already shows relative time beside it. */
  runtimeUrl: string | null;
  /** Summary fields shown in the hover card. */
  summary?: ChatHoverSummary | null;
  isActive: boolean;
  readOnly: boolean;
  /** One object for every row of a list, so a row re-renders only when its own data changes. */
  actions: ChatRowActions;
};

type ChatSnoozeChoice = 'hour' | 'tomorrow' | 'wake';

/** What a chat row can do, given the row's chat. */
type ChatRowActions = {
  open: (workspaceId: string, chatId: string) => void;
  openInSplit?: (workspaceId: string, chatId: string) => void;
  rename: (workspaceId: string, chatId: string, title: string) => void;
  pin: (workspaceId: string, chatId: string, pinned: boolean) => void;
  /** Marks the chat done, or moves it back to the inbox (inbox rows only). */
  setDone?: (workspaceId: string, chatId: string, done: boolean) => void;
  archive: (workspaceId: string, chatId: string) => void;
  fork?: (workspaceId: string, chatId: string) => void;
  /** Snooze the chat for a while, or bring it back. Only the flat list offers it. */
  snooze?: (workspaceId: string, chatId: string, choice: ChatSnoozeChoice) => void;
};

/**
 * The list's handlers as one stable object: each forwards to the latest
 * handler, and the object changes only when an optional action comes or goes.
 */
function useChatRowActions(handlers: {
  onOpenChat: ChatRowActions['open'];
  onOpenChatInSplit?: ChatRowActions['openInSplit'];
  onRenameChat: ChatRowActions['rename'];
  onPinChat: ChatRowActions['pin'];
  onSetChatDone?: ChatRowActions['setDone'];
  onArchiveChat: ChatRowActions['archive'];
  onForkChat?: ChatRowActions['fork'];
  onSnoozeChat?: ChatRowActions['snooze'];
}): ChatRowActions {
  const open = useStableCallback(handlers.onOpenChat);
  const openInSplit = useStableCallback((workspaceId: string, chatId: string) => handlers.onOpenChatInSplit?.(workspaceId, chatId));
  const rename = useStableCallback(handlers.onRenameChat);
  const pin = useStableCallback(handlers.onPinChat);
  const setDone = useStableCallback((workspaceId: string, chatId: string, done: boolean) => handlers.onSetChatDone?.(workspaceId, chatId, done));
  const archive = useStableCallback(handlers.onArchiveChat);
  const fork = useStableCallback((workspaceId: string, chatId: string) => handlers.onForkChat?.(workspaceId, chatId));
  const snooze = useStableCallback((workspaceId: string, chatId: string, choice: ChatSnoozeChoice) => handlers.onSnoozeChat?.(workspaceId, chatId, choice));
  const hasSplit = Boolean(handlers.onOpenChatInSplit);
  const hasDone = Boolean(handlers.onSetChatDone);
  const hasFork = Boolean(handlers.onForkChat);
  const hasSnooze = Boolean(handlers.onSnoozeChat);
  return useMemo(() => ({
    open,
    openInSplit: hasSplit ? openInSplit : undefined,
    rename,
    pin,
    setDone: hasDone ? setDone : undefined,
    archive,
    fork: hasFork ? fork : undefined,
    snooze: hasSnooze ? snooze : undefined,
  }), [archive, fork, hasDone, hasFork, hasSnooze, hasSplit, open, openInSplit, pin, rename, setDone, snooze]);
}

/** What an inbox row waiting on you asks for, short enough for the time's place. */
function inboxNeedsYouLabel(
  t: TFunction,
  category: ChatNotificationCategory | null | undefined,
): string | null {
  switch (category) {
    case 'approval.required':
      return t('inbox_state_approve');
    case 'question.pending':
      return t('inbox_state_answer');
    case 'plan.ready':
      return t('inbox_state_plan');
    default:
      return null;
  }
}

const ChatSubItem = memo(function ChatSubItem({
  workspaceId,
  chatId,
  title,
  projectLabel,
  branch = null,
  projectAppearance = null,
  pinned,
  done = false,
  snoozed = false,
  jumpHint = null,
  hasPendingPlan,
  updatedAt,
  runtimeUrl,
  summary,
  isActive,
  readOnly,
  actions,
}: ChatSubItemProps) {
  const onOpen = () => actions.open(workspaceId, chatId);
  const { openInSplit, setDone, fork, snooze } = actions;
  const onOpenInSplit = openInSplit ? () => openInSplit(workspaceId, chatId) : undefined;
  const onRename = (next: string) => actions.rename(workspaceId, chatId, next);
  const onPin = (next: boolean) => actions.pin(workspaceId, chatId, next);
  const onSetDone = setDone ? (next: boolean) => setDone(workspaceId, chatId, next) : undefined;
  const onArchive = () => actions.archive(workspaceId, chatId);
  const onFork = fork ? () => fork(workspaceId, chatId) : undefined;
  const onSnooze = snooze ? (choice: ChatSnoozeChoice) => snooze(workspaceId, chatId, choice) : undefined;
  const { t, tc } = useSidebarTranslation();
  const { t: tChat } = useTranslation('chat');
  const timestampCopy = useSidebarRelativeTimeCopy();
  const handoff = useHandoff();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [dropdownOpen, setDropdownOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const rowRef = useRef<HTMLLIElement>(null);
  // Scheduler-created run chats are titled "[Scheduled] <task> · <time>";
  // show a clock icon instead of the noisy prefix. Older runs carried a full
  // "— YYYY-MM-DD HH:MM" suffix — trim that for display too (the row already
  // shows relative time).
  const scheduledParts = parseScheduledChatTitle(title);
  const isScheduledChat = scheduledParts !== null;
  // The task's name, not the outcome: the outcome is the icon's job, and a row
  // reading "Succeeded" told you nothing about which task succeeded.
  const displayTitle = scheduledParts ? scheduledParts.taskTitle : title;
  const notificationCategory = useChatNotificationCategory(workspaceId, chatId, hasPendingPlan);
  // The Runtime refuses to hand off a chat with a live turn.
  const turnLive = notificationCategory === 'streaming' || notificationCategory === 'approval.required'
    || notificationCategory === 'question.pending';
  // In the inbox a row reads on three lines (T3 Code's): its project and
  // time, its title, its branch and state. In a project's tree, one line.
  const inboxRow = projectLabel !== undefined;
  const mrNumber = useChatMrNumber(workspaceId, chatId);

  // A title that changes mid-edit (the runtime naming the chat) waits until
  // the edit ends, so it never replaces what is being typed.
  useEffect(() => {
    if (!editing) setDraft(title);
  }, [editing, title]);

  useEffect(() => {
    if (readOnly) setEditing(false);
  }, [readOnly]);

  // Bring the active chat into view when the sidebar (or a long workspace
  // chat list) scrolls it off-screen. Ported from the web-client sidebar.
  useEffect(() => {
    if (isActive && rowRef.current) {
      rowRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [isActive]);

  const commit = () => {
    const next = draft.trim();
    if (!readOnly && next && next !== title) onRename(next);
    setEditing(false);
  };

  const chatMenuEntries: ActionMenuEntry[] = [
    ...(onOpenInSplit ? [{
      type: 'item' as const,
      id: 'chat-open-in-split',
      label: t('open_split_pane'),
      icon: Columns2,
      onSelect: onOpenInSplit,
    }] : []),
    {
      type: 'item',
      id: 'chat-rename',
      enabled: !readOnly,
      label: t('rename'),
      icon: Pencil,
      onSelect: () => setEditing(true),
    },
    {
      type: 'item',
      id: 'chat-pin',
      enabled: !readOnly,
      label: pinned ? t('unpin') : t('pin'),
      icon: Pin,
      onSelect: () => onPin(!pinned),
    },
    ...(onSetDone ? [{
      type: 'item' as const,
      id: 'chat-done',
      enabled: !readOnly,
      label: done ? t('mark_not_done') : t('mark_done'),
      icon: done ? Undo2 : Check,
      onSelect: () => onSetDone(!done),
    }] : []),
    ...(onSnooze ? (snoozed ? [{
      type: 'item' as const,
      id: 'chat-snooze-wake',
      label: t('snooze_wake'),
      icon: Eye,
      onSelect: () => onSnooze('wake'),
    }] : [
      {
        type: 'item' as const,
        id: 'chat-snooze-hour',
        label: t('snooze_one_hour'),
        icon: Moon,
        onSelect: () => onSnooze('hour'),
      },
      {
        type: 'item' as const,
        id: 'chat-snooze-tomorrow',
        label: t('snooze_tomorrow'),
        icon: Moon,
        onSelect: () => onSnooze('tomorrow'),
      },
    ]) : []),
    ...(onFork ? [{
      type: 'item' as const,
      id: 'chat-fork',
      enabled: !readOnly,
      label: t('fork'),
      icon: GitFork,
      onSelect: onFork,
    }] : []),
    ...(handoff?.canHandOff(workspaceId) ? [{
      type: 'item' as const,
      id: 'chat-handoff',
      enabled: !readOnly && !turnLive,
      label: tChat('handoff_menu'),
      icon: ArrowRightLeft,
      onSelect: () => handoff.openHandoff(workspaceId, chatId),
    }] : []),
    { type: 'separator' },
    {
      type: 'item',
      id: 'chat-archive',
      enabled: !readOnly,
      label: t('archive'),
      icon: Archive,
      destructive: true,
      onSelect: onArchive,
    },
  ];

  // An inbox row waiting on you says what for where its time would be (R1).
  const needsYouLabel = inboxRow ? inboxNeedsYouLabel(t, notificationCategory) : null;
  const timeSlot = (
    <>
      {jumpHint ? (
        <Kbd data-jump-hint className="ml-1 h-4 shrink-0 bg-hover px-1 text-2xs font-normal tabular-nums text-sidebar-foreground">
          {jumpHint}
        </Kbd>
      ) : needsYouLabel ? (
        <span className="ml-1 shrink-0 text-xs font-medium leading-none text-warning-foreground opacity-100 transition-opacity group-hover/sub-item:opacity-0 group-has-[:focus-visible]/sub-item:opacity-0 group-has-[[aria-haspopup=menu][data-popup-open]]/sub-item:opacity-0" data-chat-row-needs-you>
          {needsYouLabel}
        </span>
      ) : (
        <span className="ml-1 shrink-0 text-xs leading-none tabular-nums text-sidebar-muted-foreground opacity-100 transition-opacity group-hover/sub-item:opacity-0 group-has-[:focus-visible]/sub-item:opacity-0 group-has-[[aria-haspopup=menu][data-popup-open]]/sub-item:opacity-0">
          {relativeTime(updatedAt, timestampCopy)}
        </span>
      )}
    </>
  );
  const titleLine = (
    <>
      {/* The clock says this chat came from a schedule. How the run went
          is inside the chat; the sidebar only has to help you find it. */}
      {isScheduledChat && (
        <ScheduleIcon className="h-3.5 w-3.5 shrink-0 text-sidebar-muted-foreground" />
      )}
      {/* `displayTitle` is the task's name for a scheduled chat, whose raw
          title carries a timestamp the clock already implies. A `done` row
          recedes to 75% and comes back on hover, as T3's new design reads
          settled threads. */}
      <span
        className={cn(
          'min-w-0 flex-1 truncate leading-5',
          done && 'text-sidebar-foreground/75 group-hover/sub-item:text-sidebar-foreground',
        )}
      >
        {displayTitle}
      </span>
      {pinned && <Pin className="h-3.5 w-3.5 shrink-0 text-primary/70" />}
      {timeSlot}
    </>
  );

  if (editing && !readOnly) {
    return (
      <SidebarMenuSubItem ref={rowRef}>
        <div className="flex items-center gap-1 px-2">
          <Input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commit();
              if (e.key === 'Escape') {
                setDraft(title);
                setEditing(false);
              }
            }}
            className={cn('text-sm', inboxRow ? 'h-6' : 'h-8')}
          />
        </div>
      </SidebarMenuSubItem>
    );
  }

  return (
    // group/sub-item drives hover-reveal of the action menu without nesting
    // a <button> inside the chat <button> (which is invalid HTML and emits a
    // React DOM-nesting warning).
    <ActionContextMenu entries={chatMenuEntries} onOpenChange={setContextMenuOpen}>
      <SidebarMenuSubItem ref={rowRef} data-active={isActive} className="cairnly-sidebar-chat-row group/sub-item relative flex items-center">
      {/* The row's highlight: one bar from the notification dot's column
          (1.4rem left of the button) to the right edge, so the button's box
          (and its right edge) never moves. It takes the shared hover,
          pressed and selected looks from the .cairnly-sidebar-chat-row rules. */}
      <span
        aria-hidden
        className={cn(
          'cairnly-sidebar-chat-gutter pointer-events-none absolute inset-y-0 right-0 rounded-md',
          inboxRow ? 'left-0' : 'left-[-1.4rem]',
        )}
      />
      {/* Notification state. Kept OUTSIDE the button so it
          does not consume title space or participate in the row's hover
          action layout. Vertically centered for free by the li's `flex items-center`.
          Approval, streaming, and plan review show while open; completion suppresses
          only for the focused pane since other open split panes may still be unread. */}
      {notificationCategory && !inboxRow && (
        <ChatAttentionIndicator
          category={notificationCategory}
          className="pointer-events-none relative -ml-3.5 z-10"
        />
      )}
      <SidebarRowHoverCard
        label={title}
        suppressed={contextMenuOpen || dropdownOpen || dragging}
        renderContent={() => (
          <ChatHoverCardBody
            workspaceId={workspaceId}
            chatId={chatId}
            runtimeUrl={runtimeUrl}
            title={title}
            pinned={pinned}
            category={notificationCategory}
            summary={summary}
          />
        )}
      >
        <SidebarMenuSubButton size="sm" isActive={isActive} className={cn('relative flex-1 min-w-0 gap-1.5 text-sm', inboxRow ? 'h-auto px-2.5 py-2' : 'h-8 px-2')}
          render={
            <button
              type="button"
              draggable
              onDragStart={(e) => {
                setDragging(true);
                writeChatDragPayload(e.dataTransfer, { workspaceId, chatId });
              }}
              onDragEnd={() => setDragging(false)}
              onClick={onOpen}
              className="w-full text-left"
            />
          }
        >
          {/* Base UI renders the trigger AS the `render` element, and these
              are its children. Radix's `asChild` took the element as a child
              instead, and the migration left that child button here as well:
              a <button> inside a <button>, which is invalid, and -- because
              the inner one is not the flex row -- enough to drop a block-level
              icon onto its own line above the title. */}
          {inboxRow ? (
            <span className="flex min-w-0 flex-1 flex-col gap-0.5" data-chat-row-lines>
              <span className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-sidebar-muted-foreground" data-chat-row-project>
                <WorkspaceIcon appearance={projectAppearance} className="size-3.5!" />
                <span className="min-w-0 flex-1 truncate">{projectLabel}</span>
                {pinned && <Pin className="h-3 w-3 shrink-0 text-primary/70" />}
                {timeSlot}
              </span>
              <span className="flex min-w-0 items-center gap-1.5" data-chat-row-title>
                {/* Same treatment as the single-line row: the clock says the
                    chat came from a schedule, and the title drops the
                    timestamp the clock already implies. Master's inbox row
                    is a second rendering of the same chat, so it has to say
                    the same thing. */}
                {isScheduledChat && (
                  <ScheduleIcon className="h-3.5 w-3.5 shrink-0 text-sidebar-muted-foreground" />
                )}
                <span className={cn('min-w-0 truncate leading-5', done && 'text-sidebar-muted-foreground')}>
                  {displayTitle}
                </span>
              </span>
              {(branch || mrNumber !== null || notificationCategory) && (
                <span className="flex min-w-0 items-center gap-1 text-xs leading-4 text-sidebar-muted-foreground" data-chat-row-context>
                  {/* The branch name alone, as T3's rows have it; its MR follows as T3's badge. */}
                  {branch ? <span className="min-w-0 flex-1 truncate">{branch}</span> : <span className="flex-1" />}
                  <SidebarChatMrBadge workspaceId={workspaceId} chatIid={mrNumber} />
                  {notificationCategory && (
                    <ChatAttentionIndicator category={notificationCategory} className="pointer-events-none" />
                  )}
                </span>
              )}
            </span>
          ) : titleLine}
        </SidebarMenuSubButton>
      </SidebarRowHoverCard>

      {/* Action menu — sibling of the chat button (NOT nested) so we don't
          violate HTML's button-cannot-contain-button rule. Positioned absolute
          over the row's right edge; revealed on row hover via group/sub-item. */}
      <div
        className={cn(
          // Shown on hover, with keyboard focus in the row, or while its menu is
          // open (a menu, not the row's hover card, which also marks its trigger
          // open): a click leaves the row's button focused, and focus-within
          // kept these over the timestamp after the pointer left.
          'absolute flex items-center gap-0.5 opacity-0 transition-opacity group-has-[:focus-visible]/sub-item:opacity-100 group-has-[[aria-haspopup=menu][data-popup-open]]/sub-item:opacity-100 group-hover/sub-item:opacity-100',
          // On a two-line row it takes the timestamp's place on the title's line.
          inboxRow ? 'right-1.5 top-1.5' : 'right-1 top-1/2 -translate-y-1/2',
        )}
      >
        {onSetDone && !readOnly && (
          <Button
            variant="ghost"
            size="icon"
            className={SIDEBAR_ROW_ACTION_CLASS}
            onClick={() => onSetDone(!done)}
            title={done ? t('mark_not_done') : t('mark_done')}
            aria-label={done ? t('mark_not_done') : t('mark_done')}
            data-chat-done-action
          >
            {done ? <Undo2 className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
          </Button>
        )}
        <ActionDropdownMenu
          entries={chatMenuEntries}
          onOpenChange={setDropdownOpen}
          trigger={(
            <Button
              variant="ghost"
              size="icon"
              className={SIDEBAR_ROW_ACTION_CLASS}
              title={tc('more')}
              aria-label={tc('more')}
            >
              <Ellipsis className="h-3.5 w-3.5" />
            </Button>
          )}
        />
      </div>
      </SidebarMenuSubItem>
    </ActionContextMenu>
  );
});
