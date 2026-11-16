/**
 * ChatPanelHeader — per-chat title bar.
 *
 * Replaces the deleted global TopBar: exposes chat title (with inline rename),
 * pin / archive, and tool toggles scoped to this chat's workspace. In Phase C
 * this lives inside a dockview chat panel; for now it renders at the top of
 * ChatShell.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArchiveIcon,
  ArrowRightLeftIcon,
  ChevronDownIcon,
  SquareMenuIcon,
  GitForkIcon,
  PanelRightIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  XIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { useShortcutLabel } from '@/features/settings/lib/shortcuts-store';
import { ProjectCrumb } from './chat-details-card';
import { cn } from '@/lib/utils';
import type { WorkspaceAppearance } from '@shared/workspace-appearance';
import { SidebarReopenControl } from '@/shell/SidebarReopenControl';
import { shouldUseCustomTitleBar } from '@/shell/custom-title-bar';
import { useDesktopTitleBarSlot } from '@/shell/desktop-titlebar-slot';
import { PaneFullScreenButton } from '@/chat-dock/PaneFullScreenButton';
import { usePaneFullScreen } from '@/chat-dock/pane-full-screen';
import { WorkbenchTitleBar, useTopBarPlacement } from '@/chat-dock/workbench-title-bar';

/** The bar's icons, plain as T3 Code's: muted, lit on hover. */
const HEADER_ICON_CLASS = 'h-7 w-7 text-muted-foreground hover:text-foreground [&_svg]:size-4';

type ChatPanelHeaderProps = {
  workspaceId: string;
  /** Chat id — lets MR-rooted chats surface their "Open in GitLab" control. */
  chatId?: string;
  /** Display label for the workspace, shown muted as a prefix to the chat title. */
  workspaceLabel?: string | null;
  /** The project's icon and color, beside its name. */
  workspaceAppearance?: WorkspaceAppearance | null;
  /** Whether the chat's details card shows (chat-shell decides: overflow, side panel, toggle). */
  detailsOpen?: boolean;
  onToggleDetails?: () => void;
  chatTitle: string;
  isPinned: boolean;
  isStreaming?: boolean;
  onRenameChat: (title: string) => void;
  onPinChat: (pinned: boolean) => void;
  onArchiveChat?: () => void;
  onForkChat?: () => void;
  /** Move the chat and its project to another Space. */
  onHandOffChat?: () => void;
  onSplitView?: () => void;
  /** Pane whose full screen the button beside the side bar toggle switches. */
  fullScreenPaneId?: string;
  /** Absolute workspace path — drives the "Open in" menu (Finder, VS Code, Cursor, Zed). */
  workspacePath?: string | null;
  /** SSH connection details for remote workspaces — drives the "Open in" menu's remote shape. */
  workspaceSsh?: {
    host: string;
    user?: string;
    port?: number;
    remotePath: string;
  } | null;
  onClosePane?: () => void;
};

export const ChatPanelHeader = memo(function ChatPanelHeader({
  workspaceId,
  chatId,
  workspaceLabel,
  workspaceAppearance = null,
  detailsOpen = false,
  onToggleDetails,
  chatTitle,
  isPinned,
  isStreaming,
  onRenameChat,
  onPinChat,
  onArchiveChat,
  onForkChat,
  onHandOffChat,
  onSplitView,
  fullScreenPaneId,
  workspacePath,
  workspaceSsh,
  onClosePane,
}: ChatPanelHeaderProps) {
  const { t } = useTranslation(['chat', 'sidebar']);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(chatTitle);
  const inputRef = useRef<HTMLInputElement>(null);
  const customTitleBar = shouldUseCustomTitleBar();

  // A title that changes mid-edit (the runtime naming the chat) waits until
  // the edit ends, so it never replaces what is being typed.
  useEffect(() => {
    if (!editing) setDraft(chatTitle);
  }, [chatTitle, editing]);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const commit = useCallback(() => {
    const next = draft.trim();
    if (next && next !== chatTitle) onRenameChat(next);
    setEditing(false);
  }, [draft, chatTitle, onRenameChat]);

  const displayTitle = chatTitle || t('chat:new_chat_title');
  // Full screen, the conversation is one of the workbench's tabs, which
  // names it already: the bar names only the project.
  const fullScreen = usePaneFullScreen(fullScreenPaneId);
  const projectOnly = fullScreen && Boolean(workspaceLabel);
  // Full screen, the side bar is the whole pane: there is nothing to toggle,
  // and its chats are tabs, each closed from its own tab.
  const sideBarToggle = fullScreen ? undefined : onSplitView;
  const closePane = fullScreen ? undefined : onClosePane;
  const placement = useTopBarPlacement(fullScreenPaneId, chatId ? { workspaceId, chatId } : null);
  const titleLabel = projectOnly
    ? workspaceLabel!
    : workspaceLabel ? `${workspaceLabel} / ${displayTitle}` : displayTitle;

  // The project, as T3 Code's crumb: its icon and name, which open and close
  // the chat's details card (chat-details-card.tsx).
  const projectCrumb = useMemo(() => (workspaceLabel ? (
    <ProjectCrumb
      label={workspaceLabel}
      appearance={workspaceAppearance}
      detailsOpen={detailsOpen}
      onToggleDetails={onToggleDetails}
    />
  ) : null), [detailsOpen, onToggleDetails, workspaceAppearance, workspaceLabel]);

  const titleControl = useMemo(() => (
    projectOnly ? projectCrumb : editing ? (
      <Input
        ref={inputRef}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit();
          if (e.key === 'Escape') {
            setDraft(chatTitle);
            setEditing(false);
          }
        }}
        className="h-7 min-w-0 text-xs"
      />
    ) : (
      <div className="flex min-w-0 items-center gap-0.5" data-chat-crumbs>
        {projectCrumb && (
          <>
            {projectCrumb}
            <span aria-hidden className="shrink-0 px-0.5 text-muted-foreground/60">/</span>
          </>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <button
                type="button"
                className="group/title flex min-w-0 max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-left text-sm font-medium hover:bg-hover focus:outline-hidden"
              />
            }
          >
            <span className="min-w-0 truncate">{displayTitle}</span>
            {isStreaming && (
              <span
                aria-label={t('chat:streaming')}
                title={t('chat:streaming')}
                className="ml-1 inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-primary animate-pulse"
              />
            )}
            {isPinned && (
              <PinIcon className="h-3.5 w-3.5 shrink-0 text-primary/70" />
            )}
            <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/title:opacity-100 group-data-popup-open/title:opacity-100" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem onClick={() => setEditing(true)}>
              <PencilIcon className="mr-2 h-3.5 w-3.5" /> {t('sidebar:rename')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onPinChat(!isPinned)}>
              {isPinned ? (
                <>
                  <PinOffIcon className="mr-2 h-3.5 w-3.5" /> {t('sidebar:unpin')}
                </>
              ) : (
                <>
                  <PinIcon className="mr-2 h-3.5 w-3.5" /> {t('sidebar:pin')}
                </>
              )}
            </DropdownMenuItem>
            {onForkChat && (
              <DropdownMenuItem onClick={onForkChat}>
                <GitForkIcon className="mr-2 h-3.5 w-3.5" /> {t('sidebar:fork')}
              </DropdownMenuItem>
            )}
            {onHandOffChat && (
              <DropdownMenuItem disabled={isStreaming} onClick={onHandOffChat}>
                <ArrowRightLeftIcon className="mr-2 h-3.5 w-3.5" /> {t('chat:handoff_menu')}
              </DropdownMenuItem>
            )}
            {onArchiveChat && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem className="text-destructive" onClick={onArchiveChat}>
                  <ArchiveIcon className="mr-2 h-3.5 w-3.5" /> {t('sidebar:archive')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    )
  ), [
    chatTitle,
    commit,
    displayTitle,
    draft,
    editing,
    isPinned,
    isStreaming,
    onArchiveChat,
    onForkChat,
    onHandOffChat,
    onPinChat,
    projectCrumb,
    projectOnly,
    t,
  ]);

  // The panel toggle names its shortcut as the user bound it (Settings → Shortcuts).
  const sidePanelShortcut = useShortcutLabel('dock.toggle');

  // T3 Code's right-panel model: one toggle shows or hides the side panel, and
  // its tab strip's "+" (or the command palette) adds tools, so the header lists none of them.
  const panelControls = useMemo(() => (
    <>
      {(sideBarToggle || fullScreenPaneId) && (
        <div className="flex h-7 items-center text-muted-foreground" data-chat-panel-controls>
          {fullScreenPaneId && (
            <PaneFullScreenButton
              paneId={fullScreenPaneId}
              className={HEADER_ICON_CLASS}
            />
          )}
          {sideBarToggle && (
            <Button
              variant="ghost"
              size="icon"
              className={HEADER_ICON_CLASS}
              onClick={sideBarToggle}
              title={`${t('chat:toggle_side_bar')} (${sidePanelShortcut})`}
              aria-label={t('chat:toggle_side_bar')}
            >
              <PanelRightIcon className="h-4 w-4" />
            </Button>
          )}
        </div>
      )}
    </>
  ), [
    customTitleBar,
    fullScreenPaneId,
    sideBarToggle,
    sidePanelShortcut,
    t,
  ]);

  // T3 Code's bar keeps only its panel icons: the details card (where the
  // editor, branch, MR, changes, terminals, Share and Hand off now live),
  // full screen and the side panel.
  const rightControls = useMemo(() => (
    <>
      <Button
        variant="ghost"
        size="icon"
        className={cn(HEADER_ICON_CLASS, detailsOpen && 'bg-hover text-foreground')}
        onClick={onToggleDetails}
        aria-pressed={detailsOpen}
        title={t('chat:chat_details')}
        aria-label={t('chat:chat_details')}
        data-chat-details-toggle
      >
        <SquareMenuIcon size="1em" />
      </Button>
      {panelControls}
      {closePane && (
        <Button
          variant="ghost"
          size="icon"
          className={HEADER_ICON_CLASS}
          onClick={closePane}
          title={t('chat:close_pane')}
        >
          <XIcon className="h-4 w-4" />
        </Button>
      )}
    </>
  ), [closePane, detailsOpen, onToggleDetails, panelControls, t]);

  const titlebarSlot = useMemo(
    () => (customTitleBar ? { title: titleControl, titleLabel, right: rightControls } : null),
    [customTitleBar, rightControls, titleControl, titleLabel],
  );
  const titlebarContent = useDesktopTitleBarSlot(titlebarSlot);

  if (customTitleBar) return titlebarContent;
  if (placement.kind === 'hidden') return null;
  if (placement.kind === 'strip') {
    return (
      <WorkbenchTitleBar
        placement={placement}
        start={<><SidebarReopenControl />{titleControl}</>}
        end={rightControls}
      />
    );
  }

  return (
    <div className="drag flex h-10 shrink-0 items-center gap-1.5 bg-background px-3">
      <SidebarReopenControl />
      <div className="flex min-w-0 flex-1 items-center gap-1" data-chat-title-area>
        {titleControl}
      </div>
      {rightControls}
    </div>
  );
});
