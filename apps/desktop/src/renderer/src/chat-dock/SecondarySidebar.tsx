import type { DockviewApi } from 'dockview';
import { ShellSidebar } from './ShellSidebar';
import { lazy, Suspense, useContext, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BookOpenIcon, FoldersIcon, GitBranch, SearchIcon, SquareTerminalIcon } from 'lucide-react';
import { Skeleton } from '@/ui/skeleton';
import { Button } from '@/ui/button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/ui/tooltip';
import { cn } from '@/lib/utils';
import { FileSidebar } from '@/features/files/components/FileSidebar';
import { WorkspaceMemoryPanel } from '@/features/memory/components/WorkspaceMemoryPanel';
import {
  FileSearchProvider,
  useFileSearch,
} from '@/features/files/components/FileSearchContext';
import { FileTreeResizeHandle } from '@/features/files/components/FileTreeResizeHandle';
import {
  getChatSidePanelState,
  patchChatSidePanelState,
} from './conversation-pane-state-store';
import {
  getMiniDockHost,
  openGitDiffInPane,
  openGitCommitInPane,
  setSecondarySidebar,
  showPaneTool,
  type SecondarySidebarView,
} from './dock-actions';
import { SidePanelContext } from './ConversationDockLayout';
import { useDockviewPanelVisible } from './conversation-visibility';
import { useSecondarySidebarStore } from './secondary-sidebar-store';
import { activityBarClick } from './secondary-navigation-tools';
import { useSecondaryContentTarget, useSecondaryContentVisible } from './SecondaryNavigation';

const GitSidebar = lazy(() =>
  import('@/features/git/components/GitSourceControlPanel').then((module) => ({
    default: module.GitSourceControlPanel,
  })),
);
type Props = {
  workbenchApi: DockviewApi | null;
  paneId: string;
  workspaceId: string;
  chatId: string;
  /** The view shown, or none while the column is put away. */
  view: SecondarySidebarView | null;
  /** The view the activity bar has picked, shown whenever the column is out. */
  selectedView: SecondarySidebarView;
  onSelectView: (view: SecondarySidebarView) => void;
  width: number;
  onResize: (width: number) => void;
  onOpenFile: (
    path: string,
    location?: { line: number; column?: number },
  ) => void;
};
export function SecondarySidebar(props: Props) {
  return (
    <FileSearchProvider
      initialOpen={
        getChatSidePanelState(props.workspaceId, props.chatId)
          ?.secondarySidebarView === 'search'
      }
    >
      <SidebarContent {...props} />
    </FileSearchProvider>
  );
}

/**
 * The side panel's navigator column, as VS Code's side bar: put away until
 * asked for, then the view its activity bar picks (explorer, search, Git,
 * memory, shells), the bar a row of icons along its top. Clicking the
 * active view again puts it away. Views stay mounted (hidden) once visited,
 * so a search or an open tree is still there when the reader comes back.
 */
function SidebarContent({
  workbenchApi,
  paneId,
  workspaceId,
  chatId,
  view: shownView,
  selectedView,
  onSelectView,
  width,
  onResize,
  onOpenFile,
}: Props) {
  const { t } = useTranslation('chat');
  const search = useFileSearch();
  const shell = useContext(SidePanelContext)!;
  const memoryContentTarget = useSecondaryContentTarget('memory');
  const memoryContentVisible = useSecondaryContentVisible('memory');
  const shellVisible = useDockviewPanelVisible(shell.api);
  // Explorer and Search share the Files navigator; Search owns Escape-to-Explorer.
  const view =
    shownView === 'explorer' || shownView === 'search'
      ? search.open ? 'search' : 'explorer'
      : shownView;
  const shown = view !== null;
  const [visitedShells, setVisitedShells] = useState(view === 'shells');
  const [visitedGit, setVisitedGit] = useState(view === 'git');
  const [visitedMemory, setVisitedMemory] = useState(view === 'memory');
  useEffect(() => {
    if (view === 'git') setVisitedGit(true);
    if (view === 'shells') setVisitedShells(true);
    if (view === 'memory') setVisitedMemory(true);
  }, [view]);
  const show = (next: SecondarySidebarView) => {
    if (next === 'explorer' || next === 'search') search.setOpen(next === 'search');
    onSelectView(next === 'search' ? 'explorer' : next);
    useSecondarySidebarStore.getState().setOpen(true);
    getMiniDockHost(paneId)?.setVisible(true);
  };
  /** The activity bar: a view's icon shows it; the active one's puts the column away. */
  const pick = (next: SecondarySidebarView) => {
    const click = activityBarClick(view, next);
    if (click.open) show(click.view);
    else useSecondarySidebarStore.getState().setOpen(false);
  };
  const views = [
    // The side panel's own Lucide icons for these surfaces, at the strip's size.
    ['explorer', FoldersIcon, t('file_explorer_title')],
    ['search', SearchIcon, t('content_search_title')],
    ['git', GitBranch, t('git')],
    ['memory', BookOpenIcon, t('project_memory')],
    ['shells', SquareTerminalIcon, t('shells')],
  ] as const;
  useEffect(() => {
    // Restored or explicitly opened Memory tabs also mount the shared owner.
    if (memoryContentTarget) setVisitedMemory(true);
  }, [memoryContentTarget]);
  useEffect(() => {
    const kept = view ?? (search.open ? 'search' : selectedView);
    patchChatSidePanelState(workspaceId, chatId, { secondarySidebarView: kept });
  }, [workspaceId, chatId, view, selectedView, search.open]);
  useEffect(() => {
    setSecondarySidebar(paneId, {
      show,
      isActive: (next) => view === next,
    });
    return () => setSecondarySidebar(paneId, null);
  });
  return (
    <aside
      className={cn(
        'secondary-sidebar relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden border-l border-border/60 bg-background',
        !shown && 'hidden',
      )}
      data-secondary-sidebar
      data-view={view ?? 'none'}
    >
      {shown && <FileTreeResizeHandle width={width} onResize={onResize} />}
      <TooltipProvider delayDuration={350}>
        <nav
          className="flex h-10 shrink-0 items-center gap-0.5 border-b border-border/60 px-2"
          aria-label={t('side_panel_views')}
          data-secondary-sidebar-rail
        >
          {views.map(([id, Icon, title]) => {
            const active = view === id;
            return (
              <Tooltip key={id}>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={title}
                      aria-pressed={active}
                      onClick={() => pick(id)}
                      className={cn(
                        'relative text-muted-foreground hover:text-foreground',
                        active && 'text-foreground before:absolute before:inset-x-1 before:top-auto before:-bottom-2 before:h-0.5 before:rounded-full before:bg-foreground',
                      )}
                      data-secondary-sidebar-view={id}
                    />
                  }
                >
                  <Icon aria-hidden />
                </TooltipTrigger>
                <TooltipContent side="bottom">{title}</TooltipContent>
              </Tooltip>
            );
          })}
        </nav>
      </TooltipProvider>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div
        className="min-h-0 flex-1"
        hidden={view !== 'explorer' && view !== 'search'}
      >
        <FileSidebar workspaceId={workspaceId} active={view === 'explorer' && shellVisible} onOpenFile={onOpenFile} />
      </div>
      {visitedGit && (
        <div className="min-h-0 flex-1" hidden={view !== 'git'}>
          <div className="flex h-full min-h-0 flex-col">
            <div className="min-h-0 flex-1 overflow-hidden">
              <Suspense
                fallback={
                  <div className="flex flex-col gap-2 p-3">
                    <Skeleton className="h-5 w-3/4" />
                    <Skeleton className="h-5 w-full" />
                  </div>
                }
              >
                <GitSidebar
                  workspaceId={workspaceId}
                  paneId={paneId}
                  isFocused={view === 'git' && shellVisible}
                  onOpenDiff={(file) => openGitDiffInPane(paneId, file)}
                  onOpenCommitDiff={(commit, repositoryPath, path) => openGitCommitInPane(paneId, commit, repositoryPath, path)}
                />
              </Suspense>
            </div>
          </div>
        </div>
      )}
      {visitedShells && (
        <div className="min-h-0 flex-1" hidden={view !== 'shells'}>
          <ShellSidebar
            paneId={paneId}
            workspaceId={workspaceId}
            chatId={chatId}
            api={workbenchApi}
            active={view === 'shells' && shellVisible}
          />
        </div>
      )}
      {(visitedMemory || memoryContentTarget) && (
        <div
          className="min-h-0 flex-1"
          hidden={view !== 'memory'}
          data-secondary-navigation="memory"
        >
          <WorkspaceMemoryPanel
            workspaceId={workspaceId}
            contentTarget={memoryContentTarget}
            navigationVisible={view === 'memory' && shellVisible}
            contentVisible={memoryContentVisible && shellVisible}
            onNavigate={() => showPaneTool(paneId, 'memory')}
          />
        </div>
      )}
      </div>
    </aside>
  );
}
