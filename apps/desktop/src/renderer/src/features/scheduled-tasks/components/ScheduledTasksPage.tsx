/**
 * ScheduledTasksPage — the full-page Scheduled Tasks view (own sidebar entry).
 *
 * One grouped list, and a detail panel for whichever task is open. The page
 * answers two questions in the order people ask them: is anything stuck, and
 * what runs next. Everything else about a task lives in its panel.
 *
 * The layout is a PageHeader carrying the title and the page's actions, then
 * a fixed rail of tasks beside a pane that is never empty: the open task's
 * detail, or the templates when nothing is open.
 */

import { useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { CalendarClock, LayoutTemplate, Loader2, Plus, Search } from 'lucide-react';

import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Skeleton } from '@/ui/skeleton';
import { EmptyState, InlineError } from '@/ui/empty-state';
import { PageHeader } from '@/ui/page-header';
import { cn } from '@/lib/utils';
import { settle } from '@/lib/settle';
import { useRuntimeUrl } from '@/providers/host-state-provider';
import { useActiveSpace } from '@/providers/space-provider';
import { useSpaceActionOwner } from '@/features/spaces/use-space-action-owner';
import { getElectronAPI } from '@/lib/rpc';
import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';

import { useScheduledTasks } from '../use-scheduled-tasks';
import { attentionReason } from '../lib/task-groups';
import { sectionsFor } from '../lib/task-sections';
import { matchesStatus, visibleStatusFilters, type StatusFilter } from '../lib/task-filter';
import { runChatTarget, type ScheduledTask, type ScheduledTaskRun } from '../types';
import { TaskList } from './TaskList';
import { CreateScheduledTaskModal } from './CreateScheduledTaskModal';
import { FeaturedTemplates } from './FeaturedTemplates';
import { ScheduledTaskDetail } from './ScheduledTaskDetail';

export function ScheduledTasksPage({
  /** Set when the page was opened from a count on the New chat page. */
  initialStatus,
}: {
  initialStatus?: StatusFilter;
} = {}) {
  const runtimeUrl = useRuntimeUrl() || '';
  const tasksQuery = useScheduledTasks(runtimeUrl);
  const workspacesQuery = useWorkspaces();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<ScheduledTask | null>(null);
  /** Prefills a new task from an existing one (duplicate) or a template. */
  const [draft, setDraft] = useState<Partial<ScheduledTask> | null>(null);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(initialStatus ?? 'all');

  const navigate = useNavigate();
  const { activeSpace, reloadSpaces } = useActiveSpace();
  // One lease for the page: only ever used for the selected task's checkout.
  const checkoutOwner = useSpaceActionOwner(['scheduled-task-checkout', selectedId ?? '']);
  const [openingRunId, setOpeningRunId] = useState<string | null>(null);

  /**
   * Open one run's chat, adopting its checkout as a project of this Space
   * first when this Space does not have it.
   *
   * A worktree task's runs chat in the checkout, which is a workspace of its
   * own, so the route has to name that workspace rather than the task's
   * project. But the dock owns a chat route only while the workspace is one
   * of this Space's projects, and prunes panels for any other — and a
   * checkout the Runtime made during an unattended run is not one. So the
   * folder is registered first, and only then is the route worth taking.
   *
   * No try/finally: the React Compiler cannot lower one, and a renderer
   * function it skips fails the compiler's baseline test.
   */
  const openRunChat = async (task: ScheduledTask, run: ScheduledTaskRun) => {
    const target = runChatTarget(
      run, task, activeSpace.workspaceIds, activeSpace.kind === 'local',
    );
    if (!target) return;
    let workspaceId = target.workspaceId;
    if (target.attach) {
      const attach = target.attach;
      const lease = checkoutOwner.tryCapture();
      if (!lease) return;
      setOpeningRunId(run.id);
      // One `settle` around the whole adoption, so the spinner comes off on
      // the next line whatever happens inside -- a rejected call, or a
      // synchronous throw, which a `.catch` on the promise would never see.
      // `try`/`finally` would say "always clear it" far more plainly, but the
      // React Compiler skips a component that has one, which is the gap
      // `settle` exists to fill.
      const adopted = await settle(async () => {
        const attached = await getElectronAPI().attachWorktreeWorkspace(
          task.workspace_id, attach.root, attach.label, lease.owner,
        );
        // The folder resolves to the workspace the Runtime already registered
        // for it, which is the one the chat is in.
        if (!attached || !lease.isCurrent()) return null;
        // The dock reads this Space's projects, so the route is only owned
        // once this has landed.
        await reloadSpaces();
        return attached.id;
      });
      setOpeningRunId(null);
      if (!adopted.ok) {
        // Nothing opened and nothing on screen says why, so this line is the
        // only account of it.
        console.error('A scheduled run chat could not adopt its checkout', adopted.error);
        return;
      }
      if (adopted.value === null) return;
      workspaceId = adopted.value;
    }
    void navigate({
      to: '/workspace/$workspaceId/chat/$chatId',
      params: { workspaceId, chatId: target.chatId },
    });
  };

  const projectLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const ws of workspacesQuery.data ?? []) {
      map.set(ws.id, ws.label || ws.workspace_root);
    }
    return map;
  }, [workspacesQuery.data]);

  // Memoised for its identity, not its cost: `?? []` hands back a new array
  // every render, and the three useMemos below take it as a dependency. The
  // React Compiler cannot preserve memoization built on a value that is never
  // twice the same, and skips the whole component when it cannot.
  const allTasks = useMemo(() => tasksQuery.data ?? [], [tasksQuery.data]);
  const selectedTask = allTasks.find((t) => t.id === selectedId) ?? null;

  // The project list is for names only; whether a task can run is the
  // runtime's answer, on the task.
  const projectLabelFor = (task: ScheduledTask) =>
    projectLabels.get(task.workspace_id) ?? task.workspace_label ?? null;

  const tasks = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return allTasks.filter((t) => {
      const label = projectLabels.get(t.workspace_id) ?? t.workspace_label ?? '';
      if (needle && ![t.title, t.prompt, label].join(' ').toLowerCase().includes(needle)) {
        return false;
      }
      return matchesStatus(t, statusFilter, attentionReason(t) !== null);
    });
  }, [allTasks, query, statusFilter, projectLabels]);

  const sections = useMemo(
    () => sectionsFor(tasks),
    [tasks],
  );

  // Counted off every task, not the filtered set: a chip has to say how many
  // it would show, which is not the same as how many are showing now.
  const statusChips = useMemo(
    () =>
      visibleStatusFilters(
        allTasks,
        (t) => attentionReason(t) !== null,
      ),
    [allTasks],
  );

  // A 404 means this runtime doesn't serve the scheduler API yet (backend not
  // landed / older runtime). Treat it as "no tasks", not an error.
  const backendMissing =
    tasksQuery.isError &&
    (tasksQuery.error as Error & { status?: number }).status === 404;

  const inspecting = selectedTask !== null;

  // Same shell as the other full-page routes: PageHeader renders the drag
  // region / sidebar-reopen control and injects the OS titlebar title.
  const shell = (children: ReactNode) => (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <PageHeader
        title="Scheduled"
        description="Every run works in its project, on this computer — in a new chat, one it keeps, or a branch of the last run's."
      />
      {children}
    </div>
  );

  if (!runtimeUrl) {
    return shell(
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Waiting for the local
        runtime…
      </div>,
    );
  }

  const body = () => {
    if (tasksQuery.isLoading) {
      // Row-shaped, not card-shaped: a skeleton that does not match what
      // replaces it makes the list jump on load.
      return (
        <div className="flex flex-col gap-1.5">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="flex items-center gap-3 px-2.5 py-2">
              <Skeleton className="h-4 flex-1" />
              <Skeleton className="h-4 w-16" />
              <Skeleton className="h-5 w-14 rounded-full" />
            </div>
          ))}
        </div>
      );
    }
    if (tasksQuery.isError && !backendMissing) {
      return (
        <InlineError
          message={
            tasksQuery.error instanceof Error
              ? tasksQuery.error.message
              : 'Failed to load scheduled tasks'
          }
        />
      );
    }
    if (backendMissing || allTasks.length === 0) {
      // A few templates, not just the invitation to invent one. Naming the
      // feature does not tell you what a scheduled task is good for, and
      // this is the one screen where nothing else is competing for the
      // space. The catalogue keeps its own page -- these are a sample, and
      // the heading next to them says where the rest are.
      return (
        <div className="mx-auto flex w-full max-w-[720px] flex-col items-center gap-5 py-8">
          {/* The shared component rather than the same markup again: its
              heading and body sizes are the ones every other empty screen
              in the app uses, and they should keep matching without anyone
              remembering this copy exists. Its own centering padding is
              dropped because the templates below share this column. */}
          <EmptyState
            className="h-auto min-h-0 p-0"
            title="No scheduled tasks yet"
            description="Run instructions on a schedule. Start from a template below, or write your own."
            actions={
              <Button size="sm" className="gap-1" onClick={() => setCreating(true)}>
                <CalendarClock className="size-3.5" />
                New task
              </Button>
            }
          />
          {/* Picking one opens the same New task form, already filled in. */}
          <FeaturedTemplates runtimeUrl={runtimeUrl} onUse={setDraft} />
        </div>
      );
    }
    if (tasks.length === 0) {
      return (
        <EmptyState
          title="No tasks match"
          description={
            query.trim() && statusFilter !== 'all'
              ? `Nothing matching “${query.trim()}” with that status.`
              : query.trim()
                ? `Nothing matching “${query.trim()}”.`
                : 'No tasks have that status.'
          }
          actions={
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setQuery('');
                setStatusFilter('all');
              }}
            >
              Clear filters
            </Button>
          }
        />
      );
    }
    return (
      <TaskList
        sections={sections}
        runtimeUrl={runtimeUrl}
        projectLabelFor={projectLabelFor}
        selectedId={selectedId}
        onSelect={(id) => setSelectedId((prev) => (prev === id ? null : id))}
        onEdit={setEditing}
        onDuplicate={(task) => setDraft({
          ...task,
          title: `${task.title} (copy)`,
          // A duplicate made here is a new task the user made on this page.
          // Carrying the original's source chat over would hand a
          // conversation that had nothing to do with it the right to pause
          // and delete it.
          source_chat_id: null,
        })}
        // Dense single-column rows only when a task is open and the list is
        // back to being a rail. On the landing page it has the width for the
        // full tile.
        compact={inspecting}
      />
    );
  };

  return shell(
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* The list is the page until a task is open, and a 320px rail after
          that. Templates moving out to their own page is what freed the
          width; keeping the rail here would have left it as whitespace.

          Below `lg` the two cannot both fit, so an open task takes the whole
          width and closing it brings the rail back. */}
      <div
        className={cn(
          'min-h-0 overflow-y-auto',
          inspecting
            ? 'w-[320px] shrink-0 border-r border-border/60 lg:block'
            : 'flex-1',
          inspecting && 'hidden lg:block',
        )}
      >
        <div
          className={cn(
            // A centred column, like the app's other full pages; the rail
            // keeps the sidebar's 12px edge.
            'flex w-full flex-col gap-4 py-4',
            inspecting ? 'px-3' : 'mx-auto max-w-[760px] px-6',
          )}
        >
          {/* Search and the status chips appear once there is something to
              search. With no tasks at all the empty state already explains
              the feature, and controls over nothing read as clutter. */}
          {allTasks.length > 0 && (
            <div className="flex flex-col gap-2">
              {/* Searching and starting something are the same kind of act --
                  "which task" -- so they share a line. Beside an open task the
                  rail keeps only New task, as an icon. */}
              <div className="flex items-center gap-1.5">
                <div className="relative min-w-0 flex-1">
                  <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search tasks…"
                    aria-label="Search scheduled tasks"
                    className="h-8 pl-7"
                  />
                </div>
                {inspecting ? (
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-8 shrink-0 text-muted-foreground hover:text-foreground"
                    aria-label="New task"
                    title="New task"
                    onClick={() => setCreating(true)}
                  >
                    <Plus className="size-4" />
                  </Button>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 shrink-0 gap-1 text-muted-foreground hover:text-foreground"
                      onClick={() => void navigate({ to: '/scheduled-tasks/templates' })}
                    >
                      <LayoutTemplate className="size-3.5" />
                      Templates
                    </Button>
                    <Button size="sm" className="h-8 shrink-0 gap-1" onClick={() => setCreating(true)}>
                      <Plus className="size-3.5" />
                      New task
                    </Button>
                  </>
                )}
              </div>
              {/* Each filter carries its count: one that says how much it
                  would show is worth the row it costs, and one that would
                  show nothing is not here at all. */}
              <div className="flex flex-wrap items-center gap-0.5">
                {statusChips.map((entry) => (
                  <button
                    key={entry.value}
                    type="button"
                    aria-pressed={statusFilter === entry.value}
                    onClick={() => setStatusFilter(entry.value)}
                    className={cn(
                      'flex h-6 items-center gap-1.5 rounded-md px-2 text-xs transition-colors',
                      statusFilter === entry.value
                        ? 'bg-accent text-foreground'
                        : 'text-muted-foreground hover:bg-hover hover:text-foreground',
                    )}
                  >
                    {entry.label}
                    <span className="tabular-nums opacity-60">{entry.count}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {body()}
        </div>
      </div>

      {/* Only while a task is open. With nothing selected the list has the
          page to itself -- which is the whole point of templates having
          moved out to their own. */}
      {selectedTask && (
        <div className="min-w-0 flex-1 overflow-hidden bg-background">
          <div className="h-full w-full">
            <ScheduledTaskDetail
              task={selectedTask}
              runtimeUrl={runtimeUrl}
              workspaceLabel={projectLabelFor(selectedTask)}
              // The runtime's own answer, not the desktop's guess at it.
              unavailableReason={selectedTask.workspace_unavailable_reason ?? null}
              onClose={() => setSelectedId(null)}
              onEdit={() => setEditing(selectedTask)}
              onOpenRunChat={(run) => { void openRunChat(selectedTask, run); }}
              openingRunId={openingRunId}
            />
          </div>
        </div>
      )}

      {creating && (
        <CreateScheduledTaskModal runtimeUrl={runtimeUrl} onClose={() => setCreating(false)} />
      )}
      {/* Duplicate / template: a *new* task seeded from existing values, so
          it uses the create path rather than the edit one. */}
      {draft && (
        <CreateScheduledTaskModal
          runtimeUrl={runtimeUrl}
          prefill={draft}
          onClose={() => setDraft(null)}
        />
      )}
      {editing && (
        <CreateScheduledTaskModal
          // Remount per task so the form re-seeds from the one being edited.
          key={editing.id}
          runtimeUrl={runtimeUrl}
          task={editing}
          onClose={() => setEditing(null)}
        />
      )}
    </div>,
  );
}
