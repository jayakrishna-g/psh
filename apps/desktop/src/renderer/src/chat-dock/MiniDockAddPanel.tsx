import { useCallback, useEffect, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, GitBranch, BookOpenIcon, ClipboardListIcon, FoldersIcon, GlobeIcon, ShapesIcon, ListTodoIcon, MessageCirclePlusIcon, SquareTerminalIcon } from 'lucide-react';
import type { IDockviewPanelProps } from 'dockview';
import { cn } from '@/lib/utils';
import { getElectronAPI } from '@/lib/rpc';
import type { PtySessionInfo } from '@/lib/rpc';
import type { DockSurfacePanelParams } from '@shared/surface-display-types';
import {
  replaceMiniDockAddPanel,
  type MiniDockAddPanelSelection,
} from './dock-actions';
import { usePaneFullScreen } from './pane-full-screen';
import { settle } from '@/lib/settle';

type AddPanelOption = {
  id: string;
  label: string;
  /** One line on what the surface is for — this is the first thing most people
   *  read here, so the card carries it rather than relying on the label alone. */
  description?: string;
  icon: ComponentType<{ className?: string }>;
  disabled?: boolean;
  onSelect: () => void;
};

function AddPanelChoice({ option }: { option: AddPanelOption }) {
  const Icon = option.icon;
  return (
    <button
      type="button"
      disabled={option.disabled}
      onClick={option.onSelect}
      className={cn(
        'group flex flex-col items-start gap-3 rounded-xl border border-border/60 bg-card/40 p-4 text-left',
        'transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
        option.disabled
          ? 'cursor-not-allowed opacity-40'
          : 'hover:border-border hover:bg-hover',
      )}
    >
      <Icon className="h-5 w-5 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" />
      <span className="flex min-w-0 flex-col gap-1">
        <span className="truncate text-sm font-medium text-foreground">
          {option.label}
        </span>
        {option.description ? (
          <span className="text-xs leading-snug text-muted-foreground">
            {option.description}
          </span>
        ) : null}
      </span>
    </button>
  );
}

/** The "New tab" chooser: every surface a workbench tab can become. */
export function MiniDockAddPanel({
  params,
  containerApi,
  api: panelApi,
}: IDockviewPanelProps<DockSurfacePanelParams>) {
  const { paneId, workspaceId } = params;
  const addPanelId = panelApi.id;
  const { t } = useTranslation('chat');
  const [workspaceTerminals, setWorkspaceTerminals] = useState<
    PtySessionInfo[]
  >([]);
  const [openPanelIds, setOpenPanelIds] = useState(
    () => new Set(containerApi.panels.map((panel) => panel.id)),
  );
  const hasPanel = (id: string) => openPanelIds.has(id);
  useEffect(() => {
    // Several chooser tabs can be open across splits. Keep their choices in
    // sync when another chooser opens a tool or the user closes its tab.
    const refresh = () =>
      setOpenPanelIds(new Set(containerApi.panels.map((panel) => panel.id)));
    const listeners = [
      containerApi.onDidAddPanel(refresh),
      containerApi.onDidRemovePanel(refresh),
    ];
    refresh();
    return () => listeners.forEach((listener) => listener.dispose());
  }, [containerApi]);
  const replace = useCallback(
    (selection: MiniDockAddPanelSelection) => {
      replaceMiniDockAddPanel(paneId, addPanelId, selection);
    },
    [paneId, addPanelId],
  );

  // Full screen, the workbench holds the workspace's chats as tabs, so a new
  // tab can also be a new chat there: its draft, as the new chat page shows.
  const fullScreen = usePaneFullScreen(paneId);

  useEffect(() => {
    let cancelled = false;
    const requests = { latest: 0 };
    const api = getElectronAPI();
    const refresh = async () => {
      const current = ++requests.latest;
      const settled = await settle(async () => {
        const items = await api.ptyList(workspaceId);
        if (!cancelled && current === requests.latest) {
          setWorkspaceTerminals(
            items.filter(
              (item) => item.lifetime === 'workspace' && !item.attached,
            ),
          );
        }
      });
      if (!settled.ok) {
        if (!cancelled && current === requests.latest) setWorkspaceTerminals([]);
      }
    };
    // The chooser may mount just before the last terminal detaches.
    const unsubscribe = api.onPtyStatus((_id, session) => {
      if (session.workspaceId === workspaceId) void refresh();
    });
    void refresh();
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [workspaceId]);

  const options: AddPanelOption[] = [
    ...(fullScreen
      ? [{
          id: 'chat',
          label: t('new_chat_title'),
          description: t('picker_hint_chat'),
          icon: MessageCirclePlusIcon,
          onSelect: () => replace({ type: 'chat' }),
        }]
      : []),
    {
      id: 'browser',
      // Never disabled: like a terminal, each pick opens another browser tab.
      label: t('web_browser'),
      description: t('picker_hint_browser'),
      icon: GlobeIcon,
      onSelect: () => replace({ type: 'browser' }),
    },
    {
      id: 'terminal',
      label: t('terminal'),
      description: t('picker_hint_terminal'),
      icon: SquareTerminalIcon,
      onSelect: () => replace({ type: 'terminal' }),
    },
    {
      id: 'files',
      label: t('picker_files'),
      description: t('picker_hint_files'),
      icon: FoldersIcon,
      onSelect: () => replace({ type: 'tool', tool: 'files' }),
    },
    {
      id: 'git',
      label: t('git_diffs'),
      description: t('picker_hint_git'),
      icon: GitBranch,
      disabled: hasPanel('tool-git'),
      onSelect: () => replace({ type: 'tool', tool: 'git' }),
    },
    {
      id: 'plan',
      label: t('plan_panel'),
      description: t('picker_hint_plan'),
      icon: ClipboardListIcon,
      disabled: hasPanel('tool-plan'),
      onSelect: () => replace({ type: 'tool', tool: 'plan' }),
    },
    {
      id: 'artifacts',
      label: t('artifacts_panel'),
      description: t('picker_hint_artifacts'),
      icon: ShapesIcon,
      disabled: hasPanel('tool-artifacts'),
      onSelect: () => replace({ type: 'tool', tool: 'artifacts' }),
    },
    {
      id: 'todo',
      label: t('todos_panel'),
      description: t('picker_hint_todo'),
      icon: ListTodoIcon,
      disabled: hasPanel('tool-todos'),
      onSelect: () => replace({ type: 'tool', tool: 'todo' }),
    },
    {
      id: 'memory',
      label: t('memory_panel'),
      description: t('picker_hint_memory'),
      icon: BookOpenIcon,
      disabled: hasPanel('tool-memory'),
      onSelect: () => replace({ type: 'tool', tool: 'memory' }),
    },
    {
      id: 'tasks', label: t('tasks_panel'), description: t('tasks_hint'), icon: Activity,
      disabled: hasPanel('tool-tasks'), onSelect: () => replace({ type: 'tool', tool: 'tasks' }),
    },
    // Detached workspace shells, offered so a session survives its old pane.
    ...workspaceTerminals.map((session): AddPanelOption => ({
      id: `terminal-${session.id}`,
      label: t('attach_terminal', { name: session.name }),
      description: t('picker_hint_attach_terminal'),
      icon: SquareTerminalIcon,
      onSelect: () =>
        replace({
          type: 'terminal',
          attachPtyId: session.id,
          terminalName: session.name,
        }),
    })),
  ];

  return (
    // Centred rather than top-aligned: this is what a chat opens onto before
    // any surface is chosen, so it reads as a starting point instead of an
    // empty panel with controls stuck in the corner.
    <div className="flex h-full min-h-0 flex-col overflow-y-auto bg-background">
      <div className="mx-auto w-full max-w-2xl px-4 py-8">
        <div className="mb-5 text-center sm:mb-6">
          <h2 className="text-sm font-semibold text-foreground">
            {t('picker_title')}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {t('picker_subtitle')}
          </p>
        </div>
        {/* Intrinsic auto-fit: the card count is data-driven (detached
            terminals append at the end), so no fixed `sm:grid-cols-2` step can
            know the best count. `auto-fit` derives it from the pane's real
            width and collapses to one column on its own when the panel is
            narrow — no breakpoint, and no dependency on the window's width the
            way `sm:` is (the pane is a fraction of the window, so `sm:` fired
            too early whenever the side panel was squeezed). The column
            minimum is capped at the pane's own width, so a panel narrower than
            13rem gets one full-width column instead of cards cut off at its edge. */}
        <div
          className="grid gap-3"
          style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(13rem, 100%), 1fr))' }}
        >
          {options.map((option) => (
            <AddPanelChoice key={option.id} option={option} />
          ))}
        </div>
      </div>
    </div>
  );
}
