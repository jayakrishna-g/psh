import React, { useEffect, useMemo, useState, type MouseEvent } from 'react';
import {
  Bot,
  Brain,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  CircleAlert,
  CircleSlash,
  CircleDashed,
  ClipboardList,
  Download,
  FileText,
  ListTodo,
  LoaderCircle,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plug,
  RefreshCw,
  Search,
  Send,
  Server,
  Sparkles,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  formatSubAgentTaskStatus,
  subAgentTasksArray,
  type SubAgentTaskMap,
} from 'cairnly-runtime-bindings/sub-agent';
import type { SubAgentTask, SubAgentToolCall } from 'cairnly-runtime-bindings/structured';
import {
  useCatalogAifPlugins,
  useCatalogMcpServers,
  useMarketplaceSkills,
  useRuntimeInstallMutation,
  useRuntimeInstalledSkills,
  useRuntimeMcpConfig,
  useRuntimeMcpConfigGlobal,
  useRuntimeStoreRefreshMutation,
  useRuntimeChatPlan,
  useRuntimeChatPlans,
  useRuntimeChatTodos,
  useRuntimeWorkspaceMemoryFile,
  useRuntimeWorkspaceMemoryIndex,
} from 'cairnly-runtime-bindings/react';
import {
  catalogItemToRuntimeInstallInput,
  catalogSkillInstalledKeys,
  categoryList,
  dedupeSkills,
  filterCatalog,
  installedMcpItems,
  installedSkillItems,
  installedSkillKey,
  normalizeMcpServer,
  normalizePlugin,
  normalizeStoreSkill,
  withoutUploadedSkills,
  type CatalogItem,
  type CatalogKindFilter,
  type CatalogMcpItem,
  type CatalogSkillItem,
  type CatalogStatusFilter,
  type InstalledCatalogItem,
} from 'cairnly-runtime-bindings/catalog';
import type { RuntimeInstallDestination } from 'cairnly-runtime-bindings/runtime-mutations';
import type {
  Todo,
  TodoStatus,
  WorkspaceMemoryFileResponse,
  WorkspaceMemoryFileItem,
  SkillInfo,
  StoreMcpServer,
} from 'cairnly-runtime-bindings/types';

import { cn } from '@/lib/utils';
import { MarkdownResponse } from '../chat/MarkdownResponse';
import {
  RUNTIME_PANEL_TABS,
  RUNTIME_PANEL_LABELS,
  TODO_STATUS_ORDER,
  buildPlanAcceptCommand,
  buildPlanFeedbackCommand,
  coerceTodosFromExtra,
  latestPlanSlug,
  localMemoryPathFromHref,
  memoryIndexGroups,
  mcpConfigRows,
  normalizeMemoryMarkdownLinks,
  scopeLabel,
  stripLeadingPlanHeadings,
  summarizeDelegatedTasks,
  summarizeTodos,
  type RuntimePanelTab,
} from '../../runtimePanel';

type RuntimeSidePanelProps = {
  tab: RuntimePanelTab;
  presentation?: 'side' | 'editor';
  runtimeUrl: string | null;
  workspaceId: string | null;
  workspacePath: string | null;
  chatId: string | null;
  chatExtra?: Record<string, unknown> | null;
  subAgentTasks?: SubAgentTaskMap;
  onRuntimeCommand: (prompt: string) => void;
  onTabChange: (tab: RuntimePanelTab) => void;
  onClose: () => void;
};

const TAB_META: Record<RuntimePanelTab, {
  label: string;
  Icon: LucideIcon;
}> = {
  todos: { label: 'Todos', Icon: ListTodo },
  plans: { label: 'Plans', Icon: ClipboardList },
  delegated: { label: 'Tasks', Icon: Bot },
  memory: { label: 'Memory', Icon: Brain },
  skills: { label: 'Skills', Icon: Sparkles },
  mcp: { label: 'MCP', Icon: Server },
  catalog: { label: RUNTIME_PANEL_LABELS.catalog, Icon: Search },
};

const TODO_META: Record<TodoStatus, {
  label: string;
  shortLabel: string;
  Icon: LucideIcon;
  iconClassName: string;
}> = {
  in_progress: {
    label: 'In progress',
    shortLabel: 'active',
    Icon: LoaderCircle,
    iconClassName: 'text-[var(--vscode-progressBar-background,var(--vscode-textLink-foreground))]',
  },
  pending: {
    label: 'Pending',
    shortLabel: 'pending',
    Icon: CircleDashed,
    iconClassName: 'text-muted-foreground',
  },
  blocked: {
    label: 'Blocked',
    shortLabel: 'blocked',
    Icon: CircleAlert,
    iconClassName: 'text-destructive',
  },
  completed: {
    label: 'Completed',
    shortLabel: 'done',
    Icon: CheckCircle2,
    iconClassName: 'text-[var(--vscode-testing-iconPassed,#3fb950)]',
  },
};

const COMMUNITY_PAGE_SIZE = 24;

const EMPTY_MEMORY_FILES: WorkspaceMemoryFileItem[] = [];

const CATALOG_KIND_OPTIONS: Array<{ value: CatalogKindFilter; label: string }> = [
  { value: 'skills', label: 'Skills' },
  { value: 'mcp', label: 'MCP' },
  { value: 'plugins', label: 'Plugins' },
];

const CATALOG_STATUS_OPTIONS: Array<{ value: CatalogStatusFilter; label: string }> = [
  { value: 'official', label: 'Official' },
  { value: 'community', label: 'Verified Community' },
  { value: 'installed', label: 'Installed' },
];

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function PanelEmpty({
  icon: Icon,
  title,
  detail,
}: {
  icon: LucideIcon;
  title: string;
  detail?: string;
}) {
  return (
    <div className="flex h-full min-h-[160px] flex-col items-center justify-center gap-2 p-5 text-center">
      <Icon size={22} className="text-muted-foreground/60" />
      <div className="text-[0.86em] font-medium text-foreground">{title}</div>
      {detail && <div className="max-w-56 text-[0.8em] leading-relaxed text-muted-foreground">{detail}</div>}
    </div>
  );
}

function RuntimePanelTabButton({
  tab,
  active,
  onClick,
}: {
  tab: RuntimePanelTab;
  active: boolean;
  onClick: () => void;
}) {
  const meta = TAB_META[tab];
  const Icon = meta.Icon;
  return (
    <button
      type="button"
      className={cn(
        'inline-flex h-7 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-[5px] px-2 text-[0.8em] transition-colors',
        active
          ? 'bg-[var(--vscode-tab-activeBackground,var(--vscode-list-activeSelectionBackground))] text-foreground'
          : 'text-muted-foreground hover:bg-muted/45 hover:text-foreground',
      )}
      aria-pressed={active}
      onClick={onClick}
    >
      <Icon size={13} className="shrink-0" />
      <span className="truncate">{meta.label}</span>
    </button>
  );
}

function TodoRow({ todo }: { todo: Todo }) {
  const meta = TODO_META[todo.status];
  const Icon = meta.Icon;
  const label = todo.status === 'in_progress' ? todo.active_form : todo.content;
  const showContent = todo.status === 'in_progress' && todo.active_form !== todo.content;
  return (
    <li
      className={cn(
        'flex gap-2 border-b border-border/30 px-3 py-2.5 last:border-b-0',
        todo.status === 'blocked' && 'bg-[color-mix(in_srgb,var(--vscode-errorForeground)_5%,transparent)]',
      )}
    >
      <Icon
        size={14}
        className={cn('mt-0.5 shrink-0', meta.iconClassName, todo.status === 'in_progress' && 'animate-spin')}
      />
      <div className="min-w-0 flex-1">
        <div
          className={cn(
            'break-words text-[0.86em] leading-relaxed text-foreground',
            todo.status === 'completed' && 'text-muted-foreground line-through decoration-muted-foreground/40',
          )}
        >
          {label}
        </div>
        {showContent && (
          <div className="mt-0.5 break-words text-[0.78em] leading-relaxed text-muted-foreground">
            {todo.content}
          </div>
        )}
      </div>
    </li>
  );
}

function TodosRuntimeView({
  runtimeUrl,
  workspaceId,
  chatId,
  chatExtra,
}: {
  runtimeUrl: string | null;
  workspaceId: string | null;
  chatId: string | null;
  chatExtra?: Record<string, unknown> | null;
}) {
  const liveTodos = useMemo(() => coerceTodosFromExtra(chatExtra), [chatExtra]);
  const todosQuery = useRuntimeChatTodos(runtimeUrl, workspaceId, chatId, {
    enabled: liveTodos.length === 0,
    staleTime: 5_000,
    gcTime: 30_000,
    refetchInterval: liveTodos.length === 0 ? 5_000 : false,
    refetchOnWindowFocus: false,
  });
  const todos = liveTodos.length > 0 ? liveTodos : todosQuery.data ?? [];
  const summary = useMemo(() => summarizeTodos(todos), [todos]);

  if (todos.length === 0) {
    if (todosQuery.isLoading) {
      return <PanelEmpty icon={LoaderCircle} title="Loading todos" />;
    }
    if (todosQuery.error) {
      return <PanelEmpty icon={CircleAlert} title="Could not load todos" detail={errorText(todosQuery.error, 'Runtime todo request failed.')} />;
    }
    return <PanelEmpty icon={ListTodo} title="No todos yet" detail="Todos appear here when the runtime emits a task list for this chat." />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-border/40 px-3 py-3">
        <div className="grid grid-cols-4 overflow-hidden rounded-[5px] border border-border/60 bg-[var(--vscode-editor-background)]">
          {TODO_STATUS_ORDER.map((status, index) => {
            const meta = TODO_META[status];
            const count = summary.groups[status].length;
            return (
              <div
                key={status}
                className={cn(
                  'min-w-0 px-2 py-1.5',
                  index < TODO_STATUS_ORDER.length - 1 && 'border-r border-border/50',
                  status === 'blocked' && count > 0 && 'bg-[color-mix(in_srgb,var(--vscode-errorForeground)_6%,transparent)]',
                )}
              >
                <div className={cn('text-[0.96em] font-semibold', status === 'blocked' && count > 0 && 'text-destructive')}>
                  {count}
                </div>
                <div className="truncate text-[0.72em] text-muted-foreground">{meta.shortLabel}</div>
              </div>
            );
          })}
        </div>
        <div className="mt-3 flex items-center gap-2">
          <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full bg-[var(--vscode-progressBar-background,var(--vscode-textLink-foreground))]"
              style={{ width: `${String(summary.completionPercent)}%` }}
            />
          </div>
          <span className="w-10 text-right text-[0.76em] text-muted-foreground">
            {summary.completionPercent}%
          </span>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {TODO_STATUS_ORDER.map((status) => {
          const items = summary.groups[status];
          if (items.length === 0) return null;
          const meta = TODO_META[status];
          return (
            <section key={status} className="border-b border-border/40 last:border-b-0">
              <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-border/25 bg-[var(--vscode-sideBar-background)] px-3 py-1.5">
                <div className="flex min-w-0 items-center gap-1.5 text-[0.78em] font-medium text-muted-foreground">
                  <meta.Icon size={13} className={cn('shrink-0', meta.iconClassName)} />
                  <span className="truncate">{meta.label}</span>
                </div>
                <span className="rounded bg-muted px-1.5 py-0.5 text-[0.72em] text-muted-foreground">{items.length}</span>
              </div>
              <ul>
                {items.map((todo) => <TodoRow key={todo.id} todo={todo} />)}
              </ul>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function DelegatedStatusIcon({ status }: { status: SubAgentTask['status'] | SubAgentToolCall['state'] }) {
  if (status === 'completed') return <CheckCircle2 size={13} className="shrink-0 text-[var(--vscode-testing-iconPassed,#3fb950)]" />;
  if (status === 'error') return <CircleAlert size={13} className="shrink-0 text-destructive" />;
  if (status === 'aborted') return <CircleSlash size={13} className="shrink-0 text-muted-foreground" />;
  return <LoaderCircle size={13} className="shrink-0 animate-spin text-[var(--vscode-progressBar-background,var(--vscode-textLink-foreground))]" />;
}

function DelegatedToolCallRow({ call }: { call: SubAgentToolCall }) {
  const args = call.args?.trim() ?? '';
  const result = call.result?.trim() ?? '';
  const hasDetails = Boolean(args || result);
  return (
    <li className="border-t border-border/30 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <DelegatedStatusIcon status={call.state} />
        <span className="min-w-0 flex-1 truncate font-mono text-[0.78em] text-foreground">
          {call.name || call.toolCallId}
        </span>
      </div>
      {hasDetails && (
        <div className="mt-1.5 grid gap-1.5">
          {args && (
            <pre className="max-h-24 overflow-auto rounded bg-muted/35 p-2 text-[0.72em] leading-relaxed text-muted-foreground">
              {args}
            </pre>
          )}
          {result && (
            <pre
              className={cn(
                'max-h-24 overflow-auto rounded p-2 text-[0.72em] leading-relaxed',
                call.isError
                  ? 'bg-[color-mix(in_srgb,var(--vscode-errorForeground)_8%,transparent)] text-destructive'
                  : 'bg-muted/35 text-muted-foreground',
              )}
            >
              {result}
            </pre>
          )}
        </div>
      )}
    </li>
  );
}

function DelegatedTaskCard({ task }: { task: SubAgentTask }) {
  const status = formatSubAgentTaskStatus(task);
  const body = task.output?.trim() || task.error?.trim() || task.text.trim() || task.thinking.trim();
  return (
    <article
      className={cn(
        'overflow-hidden rounded-[6px] border bg-[var(--vscode-editor-background)]',
        task.status === 'error'
          ? 'border-[color-mix(in_srgb,var(--vscode-errorForeground)_45%,transparent)]'
          : 'border-border/60',
      )}
    >
      <div className="border-b border-border/30 px-3 py-2.5">
        <div className="flex items-center gap-2">
          <DelegatedStatusIcon status={task.status} />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[0.86em] font-medium text-foreground">
              {task.description.trim() || task.taskId}
            </div>
            <div className="mt-0.5 flex flex-wrap gap-1.5 text-[0.72em] text-muted-foreground">
              <span>kind: {task.subagentType}</span>
              <span>{status}</span>
              {task.toolCalls.length > 0 && <span>{task.toolCalls.length} calls</span>}
            </div>
          </div>
        </div>
        {body && (
          <div className="mt-2 whitespace-pre-wrap break-words text-[0.8em] leading-relaxed text-muted-foreground">
            {body}
          </div>
        )}
      </div>
      {task.toolCalls.length > 0 && (
        <ul>
          {task.toolCalls.map((call) => (
            <DelegatedToolCallRow key={call.toolCallId} call={call} />
          ))}
        </ul>
      )}
    </article>
  );
}

function DelegatedRuntimeView({ subAgentTasks }: { subAgentTasks?: SubAgentTaskMap }) {
  const tasks = useMemo(() => subAgentTasksArray(subAgentTasks ?? {}), [subAgentTasks]);
  const summary = useMemo(() => summarizeDelegatedTasks(tasks), [tasks]);

  if (tasks.length === 0) {
    return (
      <PanelEmpty
        icon={Bot}
        title="No delegated task activity yet"
        detail="Delegated task progress appears here when the runtime emits task events for this chat."
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-border/40 px-3 py-3">
        <div className="grid grid-cols-3 overflow-hidden rounded-[5px] border border-border/60 bg-[var(--vscode-editor-background)]">
          <div className="min-w-0 border-r border-border/50 px-2 py-1.5">
            <div className="text-[0.96em] font-semibold text-foreground">{summary.runningCount}</div>
            <div className="truncate text-[0.72em] text-muted-foreground">running</div>
          </div>
          <div className="min-w-0 border-r border-border/50 px-2 py-1.5">
            <div className="text-[0.96em] font-semibold text-foreground">{summary.completedCount}</div>
            <div className="truncate text-[0.72em] text-muted-foreground">done</div>
          </div>
          <div className={cn('min-w-0 px-2 py-1.5', summary.failedCount > 0 && 'bg-[color-mix(in_srgb,var(--vscode-errorForeground)_6%,transparent)]')}>
            <div className={cn('text-[0.96em] font-semibold', summary.failedCount > 0 && 'text-destructive')}>
              {summary.failedCount}
            </div>
            <div className="truncate text-[0.72em] text-muted-foreground">failed</div>
          </div>
        </div>
        <div className="mt-2 text-[0.76em] text-muted-foreground">
          {summary.completedToolCalls}/{summary.totalToolCalls} delegated tool calls completed
          {summary.failedToolCalls > 0 ? `, ${summary.failedToolCalls} failed` : ''}
        </div>
      </div>
      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-3">
        {tasks.map((task) => (
          <DelegatedTaskCard key={task.taskId} task={task} />
        ))}
      </div>
    </div>
  );
}

function PlansRuntimeView({
  runtimeUrl,
  workspaceId,
  chatId,
  onRuntimeCommand,
}: {
  runtimeUrl: string | null;
  workspaceId: string | null;
  chatId: string | null;
  onRuntimeCommand: (prompt: string) => void;
}) {
  const plansQuery = useRuntimeChatPlans(runtimeUrl, workspaceId, chatId);
  const plans = plansQuery.data ?? [];
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedback, setFeedback] = useState('');
  const effectiveSlug = selectedSlug && plans.some((plan) => plan.slug === selectedSlug)
    ? selectedSlug
    : latestPlanSlug(plans);
  const selectedSummary = plans.find((plan) => plan.slug === effectiveSlug) ?? null;
  const planQuery = useRuntimeChatPlan(runtimeUrl, workspaceId, chatId, effectiveSlug);
  const markdown = stripLeadingPlanHeadings(planQuery.data?.content ?? '');
  const acceptCommand = buildPlanAcceptCommand(selectedSummary?.is_active ? effectiveSlug : null);
  const feedbackCommand = buildPlanFeedbackCommand(selectedSummary?.is_active ? effectiveSlug : null, feedback);

  if (plans.length === 0) {
    if (plansQuery.isLoading) {
      return <PanelEmpty icon={LoaderCircle} title="Loading plans" />;
    }
    if (plansQuery.error) {
      return <PanelEmpty icon={CircleAlert} title="Could not load plans" detail={errorText(plansQuery.error, 'Runtime plan request failed.')} />;
    }
    return <PanelEmpty icon={ClipboardList} title="No plans yet" detail="Ask Cairnly to plan a change and the latest plan will stay available here." />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-border/40 px-2 py-2">
        <div className="flex max-h-24 flex-col gap-1 overflow-y-auto">
          {plans.map((plan) => {
            const active = plan.slug === effectiveSlug;
            return (
              <button
                key={plan.slug}
                type="button"
                className={cn(
                  'flex min-h-7 min-w-0 items-center justify-between gap-2 rounded-[5px] px-2 py-1 text-left text-[0.82em] transition-colors',
                  active ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-muted/45 hover:text-foreground',
                )}
                onClick={() => setSelectedSlug(plan.slug)}
              >
                <span className="truncate">{plan.name || plan.slug}</span>
                {plan.is_active && <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[0.72em] text-primary">active</span>}
              </button>
            );
          })}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2 border-b border-border/30 px-3 py-2">
        <ClipboardList size={14} className="shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[0.88em] font-medium text-foreground">
            {selectedSummary?.name || effectiveSlug || 'Plan'}
          </div>
          {selectedSummary?.created_at && (
            <div className="truncate text-[0.74em] text-muted-foreground">
              {new Date(selectedSummary.created_at).toLocaleString()}
            </div>
          )}
        </div>
      </div>
      {selectedSummary?.is_active && (
        <div className="shrink-0 border-b border-border/30 px-3 py-2">
          <div className="flex items-center gap-2">
            {!feedbackOpen && (
              <button
                type="button"
                className="inline-flex min-h-7 items-center gap-1.5 rounded-[5px] px-2 text-[0.78em] text-muted-foreground hover:bg-muted/45 hover:text-foreground"
                onClick={() => setFeedbackOpen(true)}
              >
                <Pencil size={12} />
                Revise
              </button>
            )}
            <div className="flex-1" />
            <button
              type="button"
              className="inline-flex min-h-7 items-center gap-1.5 rounded-[5px] border border-primary/40 px-2 text-[0.78em] text-primary hover:bg-primary/10"
              disabled={!acceptCommand}
              onClick={() => {
                if (acceptCommand) onRuntimeCommand(acceptCommand);
              }}
            >
              <CheckCircle2 size={12} />
              Accept & edit
            </button>
          </div>
          {feedbackOpen && (
            <div className="mt-2 grid gap-1.5">
              <textarea
                className="min-h-[54px] w-full resize-y rounded-[5px] border border-border bg-input px-2 py-1.5 text-[0.82em] text-input-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
                placeholder="Describe the changes you want..."
                value={feedback}
                onChange={(event) => setFeedback(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    if (feedbackCommand) {
                      onRuntimeCommand(feedbackCommand);
                      setFeedback('');
                      setFeedbackOpen(false);
                    }
                  }
                }}
                autoFocus
              />
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  className="inline-flex min-h-7 items-center rounded-[5px] px-2 text-[0.78em] text-muted-foreground hover:bg-muted/45 hover:text-foreground"
                  onClick={() => {
                    setFeedbackOpen(false);
                    setFeedback('');
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="inline-flex min-h-7 items-center gap-1.5 rounded-[5px] border border-primary/40 px-2 text-[0.78em] text-primary hover:bg-primary/10 disabled:opacity-50"
                  disabled={!feedbackCommand}
                  onClick={() => {
                    if (!feedbackCommand) return;
                    onRuntimeCommand(feedbackCommand);
                    setFeedback('');
                    setFeedbackOpen(false);
                  }}
                >
                  <Send size={12} />
                  Send feedback
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-10 pt-3 text-[0.86em] leading-relaxed">
        {planQuery.isLoading && !planQuery.data ? (
          <PanelEmpty icon={LoaderCircle} title="Loading plan" />
        ) : planQuery.error ? (
          <PanelEmpty icon={CircleAlert} title="Could not load plan" detail={errorText(planQuery.error, 'Runtime plan request failed.')} />
        ) : (
          <MarkdownResponse>{markdown || 'No plan content.'}</MarkdownResponse>
        )}
      </div>
    </div>
  );
}

function MemoryFileView({
  file,
  isLoading,
  error,
  selectedPath,
  knownPaths,
  onSelectPath,
}: {
  file: WorkspaceMemoryFileResponse | undefined;
  isLoading: boolean;
  error: unknown;
  selectedPath: string | null;
  knownPaths: ReadonlySet<string>;
  onSelectPath: (path: string) => void;
}) {
  function handleMarkdownClick(event: MouseEvent<HTMLDivElement>) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const anchor = target.closest('a[href]');
    if (!(anchor instanceof HTMLAnchorElement)) return;
    const candidate = localMemoryPathFromHref(anchor.getAttribute('href') ?? '');
    if (!candidate?.endsWith('.md') || !knownPaths.has(candidate)) return;
    event.preventDefault();
    onSelectPath(candidate);
  }

  if (!selectedPath) {
    return <PanelEmpty icon={FileText} title="No memory file selected" />;
  }
  if (isLoading && !file) {
    return <PanelEmpty icon={LoaderCircle} title="Loading memory" />;
  }
  if (error) {
    return <PanelEmpty icon={CircleAlert} title="Could not load memory" detail={errorText(error, 'Runtime memory request failed.')} />;
  }
  if (!file) {
    return <PanelEmpty icon={FileText} title="No memory file selected" />;
  }

  const metadata = file.metadata;
  const markdown = metadata.kind === 'index'
    ? normalizeMemoryMarkdownLinks(file.markdown, knownPaths)
    : file.markdown;
  const title = metadata.name || metadata.slug || file.path;

  return (
    <div className="flex h-full min-h-0 flex-col">
      {metadata.kind === 'entry' && (
        <div className="flex shrink-0 items-start gap-2 border-b border-border/30 px-3 py-2">
          <FileText size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-[0.88em] font-medium text-foreground">{title}</span>
              {metadata.type && (
                <span className="shrink-0 rounded bg-primary/15 px-1.5 py-0.5 text-[0.68em] uppercase tracking-wide text-primary">
                  {metadata.type}
                </span>
              )}
            </div>
            {metadata.description && (
              <div className="mt-0.5 truncate text-[0.74em] text-muted-foreground">{metadata.description}</div>
            )}
          </div>
        </div>
      )}
      <div
        className="min-h-0 flex-1 overflow-y-auto px-3 pb-10 pt-3 text-[0.86em] leading-relaxed"
        onClickCapture={handleMarkdownClick}
      >
        <MarkdownResponse className="[&_a]:font-medium [&_a]:text-primary [&_a]:underline [&_a]:decoration-primary/60 [&_a]:underline-offset-2 hover:[&_a]:decoration-primary">
          {markdown || 'No memory content.'}
        </MarkdownResponse>
      </div>
    </div>
  );
}

function MemoryRuntimeView({
  runtimeUrl,
  workspaceId,
}: {
  runtimeUrl: string | null;
  workspaceId: string | null;
}) {
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [isIndexCollapsed, setIsIndexCollapsed] = useState(false);
  const indexQuery = useRuntimeWorkspaceMemoryIndex(runtimeUrl, workspaceId, {
    staleTime: 5_000,
    gcTime: 30_000,
    refetchInterval: 5_000,
    refetchOnWindowFocus: false,
  });
  const files = indexQuery.data?.files ?? EMPTY_MEMORY_FILES;
  const knownPaths = useMemo(
    () => new Set(files.map((item) => item.path)),
    [files],
  );
  const groups = useMemo(
    () => memoryIndexGroups(files),
    [files],
  );

  useEffect(() => {
    if (!indexQuery.data) return;
    if (!selectedPath || !knownPaths.has(selectedPath)) {
      setSelectedPath(indexQuery.data.default_path);
    }
  }, [indexQuery.data, knownPaths, selectedPath]);

  const fileQuery = useRuntimeWorkspaceMemoryFile(runtimeUrl, workspaceId, selectedPath, {
    enabled: Boolean(selectedPath),
    staleTime: 5_000,
    gcTime: 30_000,
    refetchInterval: selectedPath ? 5_000 : false,
    refetchOnWindowFocus: false,
  });

  if (!indexQuery.data?.files.length) {
    if (indexQuery.isLoading) {
      return <PanelEmpty icon={LoaderCircle} title="Loading memory" />;
    }
    if (indexQuery.error) {
      return <PanelEmpty icon={CircleAlert} title="Could not load memory" detail={errorText(indexQuery.error, 'Runtime memory request failed.')} />;
    }
    return <PanelEmpty icon={Brain} title="No project memory" detail="Workspace memory files will appear here when the runtime creates them." />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border/40 px-2 py-2">
        <button
          type="button"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[5px] text-muted-foreground hover:bg-muted/45 hover:text-foreground"
          aria-label={isIndexCollapsed ? 'Show memory index' : 'Hide memory index'}
          title={isIndexCollapsed ? 'Show memory index' : 'Hide memory index'}
          aria-pressed={isIndexCollapsed}
          onClick={() => setIsIndexCollapsed((collapsed) => !collapsed)}
        >
          {isIndexCollapsed ? <PanelLeftOpen size={13} /> : <PanelLeftClose size={13} />}
        </button>
        <button
          type="button"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[5px] text-muted-foreground hover:bg-muted/45 hover:text-foreground"
          aria-label="Refresh memory"
          title="Refresh memory"
          onClick={() => {
            void indexQuery.refetch();
            void fileQuery.refetch();
          }}
        >
          <RefreshCw size={13} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[0.88em] font-medium text-foreground">Project memory</div>
          <div className="truncate text-[0.74em] text-muted-foreground">Memories collected for this workspace</div>
        </div>
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[0.72em] text-muted-foreground">
          {Math.max(0, files.length - 1)}
        </span>
      </div>
      <div
        className={cn(
          'grid min-h-0 flex-1',
          isIndexCollapsed
            ? 'grid-cols-[minmax(0,1fr)]'
            : 'grid-cols-[minmax(126px,38%)_minmax(0,1fr)]',
        )}
      >
        {!isIndexCollapsed && (
          <MemoryIndexRail
            groups={groups}
            selectedPath={selectedPath}
            onSelectPath={setSelectedPath}
          />
        )}
        <MemoryFileView
          file={fileQuery.data}
          isLoading={fileQuery.isFetching}
          error={fileQuery.error}
          selectedPath={selectedPath}
          knownPaths={knownPaths}
          onSelectPath={setSelectedPath}
        />
      </div>
    </div>
  );
}

function MemoryIndexRail({
  groups,
  selectedPath,
  onSelectPath,
}: {
  groups: ReturnType<typeof memoryIndexGroups>;
  selectedPath: string | null;
  onSelectPath: (path: string) => void;
}) {
  return (
    <div className="min-h-0 overflow-y-auto border-r border-border/40 bg-[color-mix(in_srgb,var(--vscode-sideBar-background)_86%,var(--vscode-editor-background))]">
      {groups.map((group) => (
        <section key={group.id} className="border-b border-border/30 last:border-b-0">
          <div className="sticky top-0 z-10 border-b border-border/20 bg-[var(--vscode-sideBar-background)] px-2 py-1.5 text-[0.7em] font-medium uppercase tracking-wide text-muted-foreground">
            {group.label}
          </div>
          <div className="py-1">
            {group.entries.map((entry) => {
              const active = entry.path === selectedPath;
              return (
                <button
                  key={entry.path}
                  type="button"
                  className={cn(
                    'grid w-full grid-cols-[auto_1fr] items-start gap-1.5 px-2 py-1.5 text-left transition-colors',
                    active
                      ? 'bg-accent text-foreground'
                      : 'text-muted-foreground hover:bg-muted/45 hover:text-foreground',
                  )}
                  title={entry.path}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => onSelectPath(entry.path)}
                >
                  <span className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded bg-muted/70 text-[0.62em] font-semibold text-muted-foreground">
                    {entry.badge ?? <FileText size={10} />}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate text-[0.8em] font-medium">{entry.label}</span>
                    {entry.detail && (
                      <span className="mt-0.5 block line-clamp-2 break-words text-[0.68em] leading-snug opacity-80">
                        {entry.detail}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

function SkillRow({ skill }: { skill: SkillInfo }) {
  return (
    <li className="border-b border-border/30 px-3 py-2.5 last:border-b-0">
      <div className="flex min-w-0 items-center gap-2">
        <Sparkles size={14} className="shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-[0.88em] font-medium text-foreground">
          /{skill.name}
        </span>
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[0.7em] text-muted-foreground">
          {scopeLabel(skill.scope)}
        </span>
      </div>
      <div className="mt-1 break-words text-[0.78em] leading-relaxed text-muted-foreground">
        {skill.description || 'Installed runtime skill'}
      </div>
      {skill.source_path && (
        <code className="mt-1 block truncate text-[0.72em] text-muted-foreground/80" title={skill.source_path}>
          {skill.source_path}
        </code>
      )}
    </li>
  );
}

function SkillsRuntimeView({
  runtimeUrl,
  workspaceId,
}: {
  runtimeUrl: string | null;
  workspaceId: string | null;
}) {
  const skillsQuery = useRuntimeInstalledSkills(runtimeUrl, workspaceId);
  const skills = skillsQuery.data ?? [];

  if (skills.length === 0) {
    if (skillsQuery.isLoading) {
      return <PanelEmpty icon={LoaderCircle} title="Loading skills" />;
    }
    if (skillsQuery.error) {
      return <PanelEmpty icon={CircleAlert} title="Could not load skills" detail={errorText(skillsQuery.error, 'Runtime skill request failed.')} />;
    }
    return <PanelEmpty icon={Sparkles} title="No installed skills" detail="Installed skills appear here and are also available as slash prompts." />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/40 px-3 py-2">
        <div className="min-w-0">
          <div className="truncate text-[0.88em] font-medium text-foreground">Installed runtime skills</div>
          <div className="truncate text-[0.74em] text-muted-foreground">Available as slash prompts in this workspace</div>
        </div>
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[0.72em] text-muted-foreground">
          {skills.length}
        </span>
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto">
        {skills.map((skill) => (
          <SkillRow key={`${skill.scope}-${skill.name}-${skill.source_path ?? ''}`} skill={skill} />
        ))}
      </ul>
    </div>
  );
}

function serverLabel(server: StoreMcpServer): string {
  return server.display_name || server.name || server.server_id || server.id || 'MCP server';
}

function McpServerList({
  title,
  servers,
}: {
  title: string;
  servers: StoreMcpServer[] | undefined;
}) {
  if (!servers?.length) return null;
  return (
    <section className="border-b border-border/40">
      <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-border/25 bg-[var(--vscode-sideBar-background)] px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5 text-[0.78em] font-medium text-muted-foreground">
          <Plug size={13} className="shrink-0" />
          <span className="truncate">{title}</span>
        </div>
        <span className="rounded bg-muted px-1.5 py-0.5 text-[0.72em] text-muted-foreground">{servers.length}</span>
      </div>
      <ul>
        {servers.map((server) => (
          <li key={server.server_id || server.id || serverLabel(server)} className="border-b border-border/30 px-3 py-2.5 last:border-b-0">
            <div className="truncate text-[0.86em] font-medium text-foreground">{serverLabel(server)}</div>
            <div className="mt-0.5 flex flex-wrap gap-1.5">
              {(server.server_id || server.id) && (
                <code className="rounded bg-muted/50 px-1.5 py-0.5 text-[0.72em] text-muted-foreground">
                  {server.server_id || server.id}
                </code>
              )}
              {server.transport && (
                <span className="rounded bg-muted/50 px-1.5 py-0.5 text-[0.72em] text-muted-foreground">
                  {server.transport}
                </span>
              )}
              {server.runtime_managed && (
                <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[0.72em] text-primary">
                  runtime-managed
                </span>
              )}
            </div>
            {server.description && (
              <div className="mt-1 break-words text-[0.78em] leading-relaxed text-muted-foreground">
                {server.description}
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function McpConfigSection({
  title,
  servers,
  error,
  loading,
}: {
  title: string;
  servers: Record<string, unknown> | null | undefined;
  error: unknown;
  loading: boolean;
}) {
  const rows = mcpConfigRows(servers);
  return (
    <section className="border-b border-border/40">
      <div className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-border/25 bg-[var(--vscode-sideBar-background)] px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5 text-[0.78em] font-medium text-muted-foreground">
          <Server size={13} className="shrink-0" />
          <span className="truncate">{title}</span>
        </div>
        {rows.length > 0 && <span className="rounded bg-muted px-1.5 py-0.5 text-[0.72em] text-muted-foreground">{rows.length}</span>}
      </div>
      {loading ? (
        <div className="px-3 py-3 text-[0.8em] text-muted-foreground">Loading...</div>
      ) : error ? (
        <div className="px-3 py-3 text-[0.8em] text-destructive">{errorText(error, 'Could not load MCP config.')}</div>
      ) : rows.length === 0 ? (
        <div className="px-3 py-3 text-[0.8em] text-muted-foreground">No configured servers.</div>
      ) : (
        <ul>
          {rows.map((row) => (
            <li key={row.name} className="border-b border-border/30 px-3 py-2.5 last:border-b-0">
              <div className="truncate text-[0.86em] font-medium text-foreground">{row.name}</div>
              {row.details && (
                <code className="mt-1 block truncate text-[0.72em] text-muted-foreground" title={row.details}>
                  {row.details}
                </code>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function McpRuntimeView({
  runtimeUrl,
  workspacePath,
}: {
  runtimeUrl: string | null;
  workspacePath: string | null;
}) {
  const workspaceQuery = useRuntimeMcpConfig(runtimeUrl, workspacePath);
  const globalQuery = useRuntimeMcpConfigGlobal(runtimeUrl);

  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <McpConfigSection
        title="Workspace MCP config"
        servers={workspaceQuery.data?.mcp_servers}
        error={workspaceQuery.error}
        loading={workspaceQuery.isLoading}
      />
      <McpConfigSection
        title="Global MCP config"
        servers={globalQuery.data?.mcp_servers}
        error={globalQuery.error}
        loading={globalQuery.isLoading}
      />
      <McpServerList title="Enabled runtime MCP servers" servers={workspaceQuery.data?.enabled_mcp_servers ?? globalQuery.data?.enabled_mcp_servers} />
      <McpServerList title="Runtime-managed MCP servers" servers={workspaceQuery.data?.runtime_mcp_servers ?? globalQuery.data?.runtime_mcp_servers} />
    </div>
  );
}

function useDebouncedValue<T>(value: T, delay = 250): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [delay, value]);
  return debounced;
}

function usesCommunityCatalog(kindFilter: CatalogKindFilter, statusFilter: CatalogStatusFilter): boolean {
  return kindFilter === 'skills' && statusFilter === 'community';
}

function mcpInstalledKey(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase();
  return normalized || null;
}

function catalogItemBadges(item: CatalogItem): string[] {
  if (item.kind === 'skill') {
    return [
      item.source === 'community' ? 'verified community' : 'official',
      item.publisher ?? item.author ?? null,
      item.category ?? null,
    ].filter((value): value is string => Boolean(value));
  }
  if (item.kind === 'mcp-server') {
    return [
      item.runtime_managed || item.enabled_by_default ? 'runtime' : 'catalog',
      item.transport ?? item.server_type ?? null,
      item.category ?? item.service_category ?? null,
    ].filter((value): value is string => Boolean(value));
  }
  return [
    'plugin',
    item.related_skills.length > 0 ? `${String(item.related_skills.length)} skills` : null,
  ].filter((value): value is string => Boolean(value));
}

function catalogResultItems(filtered: ReturnType<typeof filterCatalog>): Array<CatalogItem | InstalledCatalogItem> {
  return [
    ...filtered.officialSkills,
    ...filtered.communitySkills,
    ...filtered.mcpServers,
    ...filtered.plugins,
    ...filtered.installed,
  ];
}

function CatalogSegmented<T extends string>({
  value,
  options,
  disabledValues,
  ariaLabel,
  onChange,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  disabledValues?: ReadonlySet<T>;
  ariaLabel: string;
  onChange: (value: T) => void;
}) {
  return (
    <div
      className="flex min-w-0 gap-1 rounded-[6px] bg-[color-mix(in_srgb,var(--vscode-editor-background)_72%,transparent)] p-1"
      role="group"
      aria-label={ariaLabel}
    >
      {options.map((option) => {
        const active = option.value === value;
        const disabled = disabledValues?.has(option.value) ?? false;
        return (
          <button
            key={option.value}
            type="button"
            className={cn(
              'inline-flex h-7 min-w-0 flex-1 items-center justify-center rounded-[5px] px-2 text-[0.78em] transition-colors',
              active
                ? 'bg-[var(--vscode-tab-activeBackground,var(--vscode-list-activeSelectionBackground))] text-foreground'
                : 'text-muted-foreground hover:bg-muted/45 hover:text-foreground',
              disabled && 'pointer-events-none opacity-45',
            )}
            aria-pressed={active}
            aria-disabled={disabled}
            disabled={disabled}
            onClick={() => onChange(option.value)}
          >
            <span className="truncate">{option.label}</span>
          </button>
        );
      })}
    </div>
  );
}

function CatalogNotice({
  kind,
  text,
}: {
  kind: 'error' | 'success' | 'warning';
  text: string;
}) {
  return (
    <div
      className={cn(
        'rounded-[5px] border px-2.5 py-2 text-[0.78em] leading-relaxed',
        kind === 'error'
          ? 'border-[color-mix(in_srgb,var(--vscode-errorForeground)_45%,transparent)] bg-[color-mix(in_srgb,var(--vscode-errorForeground)_8%,transparent)] text-foreground'
          : kind === 'success'
            ? 'border-[color-mix(in_srgb,var(--vscode-testing-iconPassed,#3fb950)_45%,transparent)] bg-[color-mix(in_srgb,var(--vscode-testing-iconPassed,#3fb950)_8%,transparent)] text-foreground'
            : 'border-border/60 bg-muted/30 text-muted-foreground',
      )}
      role="status"
      aria-live="polite"
    >
      {text}
    </div>
  );
}

function CatalogInstalledRow({ item }: { item: InstalledCatalogItem }) {
  const Icon = item.kind === 'installed-skill' ? Sparkles : Plug;
  return (
    <li className="border-b border-border/30 px-3 py-2.5 last:border-b-0">
      <div className="flex min-w-0 items-center gap-2">
        <Icon size={14} className="shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-[0.88em] font-medium text-foreground">
          {item.kind === 'installed-skill' ? `/${item.display_name}` : item.display_name}
        </span>
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[0.7em] text-muted-foreground">
          {scopeLabel(item.scope)}
        </span>
      </div>
      {item.description && (
        <div className="mt-1 break-words text-[0.78em] leading-relaxed text-muted-foreground">
          {item.description}
        </div>
      )}
      {item.source_path && (
        <code className="mt-1 block truncate text-[0.72em] text-muted-foreground/80" title={item.source_path}>
          {item.source_path}
        </code>
      )}
    </li>
  );
}

function CatalogItemRow({
  item,
  destination,
  canInstallWorkspace,
  installedSkillKeys,
  installedMcpKeys,
  installingId,
  onInstall,
}: {
  item: CatalogItem;
  destination: RuntimeInstallDestination;
  canInstallWorkspace: boolean;
  installedSkillKeys: ReadonlySet<string>;
  installedMcpKeys: ReadonlySet<string>;
  installingId: string | null;
  onInstall: (item: CatalogSkillItem | CatalogMcpItem) => void;
}) {
  const Icon = item.kind === 'skill' ? Sparkles : item.kind === 'mcp-server' ? Plug : Package;
  const badges = catalogItemBadges(item).slice(0, 3);
  const description = item.description || (item.kind === 'plugin' ? item.path : null);
  const isInstalling = installingId === item.id;
  const installed = item.kind === 'skill'
    ? catalogSkillInstalledKeys(item).some((key) => installedSkillKeys.has(key))
    : item.kind === 'mcp-server'
      ? [item.server_id, item.id, item.name, item.display_name].some((value) => {
          const key = mcpInstalledKey(value);
          return Boolean(key && installedMcpKeys.has(key));
        })
      : false;
  const runtimeManaged = item.kind === 'mcp-server' && (
    item.runtime_managed || item.readonly || item.enabled_by_default
  );
  const installUnavailable = item.kind === 'plugin'
    || installed
    || runtimeManaged
    || (item.kind === 'skill' && !item.installable)
    || (destination === 'workspace' && !canInstallWorkspace);
  const actionLabel = isInstalling
    ? 'Installing'
    : installed
      ? 'Installed'
      : runtimeManaged
        ? 'Runtime'
        : item.kind === 'plugin' || (item.kind === 'skill' && !item.installable)
          ? 'Unavailable'
          : 'Install';

  return (
    <li className="border-b border-border/30 px-3 py-2.5 last:border-b-0">
      <div className="flex items-start gap-2">
        <Icon size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="min-w-0 max-w-full truncate text-[0.88em] font-medium text-foreground">
              {item.display_name}
            </span>
            {badges.map((badge) => (
              <span key={badge} className="shrink-0 rounded bg-muted/70 px-1.5 py-0.5 text-[0.68em] text-muted-foreground">
                {badge}
              </span>
            ))}
          </div>
          {description && (
            <div className="mt-1 line-clamp-3 break-words text-[0.78em] leading-relaxed text-muted-foreground">
              {description}
            </div>
          )}
          {item.kind === 'skill' && item.tags.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-1">
              {item.tags.slice(0, 4).map((tag) => (
                <span key={tag} className="rounded bg-muted/45 px-1.5 py-0.5 text-[0.68em] text-muted-foreground">
                  {tag}
                </span>
              ))}
            </div>
          )}
          {item.kind === 'mcp-server' && (item.command || item.url) && (
            <code className="mt-1 block truncate text-[0.72em] text-muted-foreground/80" title={item.command ?? item.url ?? undefined}>
              {item.command || item.url}
            </code>
          )}
        </div>
        <button
          type="button"
          className="inline-flex min-h-7 shrink-0 items-center gap-1.5 rounded-[5px] border border-primary/35 px-2 text-[0.76em] text-primary hover:bg-primary/10 disabled:border-border/45 disabled:text-muted-foreground disabled:opacity-70"
          disabled={installUnavailable || isInstalling}
          onClick={() => {
            if (item.kind === 'skill' || item.kind === 'mcp-server') onInstall(item);
          }}
        >
          {isInstalling ? <LoaderCircle size={12} className="animate-spin" /> : <Download size={12} />}
          {actionLabel}
        </button>
      </div>
    </li>
  );
}

function CatalogRuntimeView({
  runtimeUrl,
  workspaceId,
  workspacePath,
}: {
  runtimeUrl: string | null;
  workspaceId: string | null;
  workspacePath: string | null;
}) {
  const [kindFilter, setKindFilter] = useState<CatalogKindFilter>('skills');
  const [statusFilter, setStatusFilter] = useState<CatalogStatusFilter>('official');
  const [search, setSearch] = useState('');
  const [selectedCategories, setSelectedCategories] = useState<Set<string>>(() => new Set());
  const [communityPage, setCommunityPage] = useState(0);
  const [destination, setDestination] = useState<RuntimeInstallDestination>(workspacePath ? 'workspace' : 'global');
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'error' | 'success' | 'warning'; text: string } | null>(null);
  const debouncedSearch = useDebouncedValue(search, 300);
  const trimmedCommunityQuery = debouncedSearch.trim();
  const communityCatalogActive = usesCommunityCatalog(kindFilter, statusFilter);

  const officialSkillsQuery = useMarketplaceSkills({
    runtimeUrl,
    storeType: 'in_house',
    limit: 200,
  });
  const aifPluginsQuery = useCatalogAifPlugins(runtimeUrl);
  const communityQuery = useMarketplaceSkills({
    runtimeUrl,
    storeType: 'community',
    query: trimmedCommunityQuery,
    page: communityPage,
    limit: COMMUNITY_PAGE_SIZE,
    enabled: communityCatalogActive && (trimmedCommunityQuery.length === 0 || trimmedCommunityQuery.length >= 2),
  });
  const mcpQuery = useCatalogMcpServers(runtimeUrl);
  const installedSkillsQuery = useRuntimeInstalledSkills(runtimeUrl, workspaceId);
  const globalMcpQuery = useRuntimeMcpConfigGlobal(runtimeUrl);
  const workspaceMcpQuery = useRuntimeMcpConfig(runtimeUrl, workspacePath);
  const installMutation = useRuntimeInstallMutation({ runtimeUrl, workspaceId, workspaceRoot: workspacePath });
  const refreshMutation = useRuntimeStoreRefreshMutation(runtimeUrl);

  useEffect(() => {
    setCommunityPage(0);
  }, [debouncedSearch, kindFilter, statusFilter]);

  useEffect(() => {
    setSelectedCategories(new Set());
  }, [kindFilter, statusFilter]);

  useEffect(() => {
    if (!workspacePath && destination === 'workspace') setDestination('global');
  }, [destination, workspacePath]);

  const skills = useMemo(() => {
    // Uploaded skills install only by skill_id, which this panel doesn't send.
    const officialSkills = withoutUploadedSkills(officialSkillsQuery.data?.items ?? []).map(normalizeStoreSkill);
    const communitySkills = withoutUploadedSkills(communityQuery.data?.items ?? []).map(normalizeStoreSkill);
    // Official copies of one skill (AIF and admin-published) merge by name;
    // Verified Community skills are distinct skills even when names match, so
    // they're only deduplicated by identity.
    const seen = new Set<string>();
    const verified = communitySkills.filter((item) => !seen.has(item.id) && Boolean(seen.add(item.id)));
    return [...dedupeSkills([], officialSkills), ...verified].sort((a, b) => a.display_name.localeCompare(b.display_name));
  }, [communityQuery.data, officialSkillsQuery.data]);

  const plugins = useMemo(
    () => (aifPluginsQuery.data?.items ?? []).map(normalizePlugin),
    [aifPluginsQuery.data],
  );

  const mcpServers = useMemo(
    () => (mcpQuery.data ?? []).map(normalizeMcpServer),
    [mcpQuery.data],
  );

  const installed = useMemo<InstalledCatalogItem[]>(() => {
    const globalAliases = Object.keys(globalMcpQuery.data?.mcp_servers ?? {});
    const workspaceAliases = Object.keys(workspaceMcpQuery.data?.mcp_servers ?? {});
    const runtimeById = new Map<string, CatalogMcpItem>();
    for (const server of [
      ...mcpServers,
      ...(globalMcpQuery.data?.runtime_mcp_servers ?? []).map(normalizeMcpServer),
      ...(workspaceMcpQuery.data?.runtime_mcp_servers ?? []).map(normalizeMcpServer),
    ]) {
      if (
        server.runtime_managed
        || server.enabled_by_default
        || server.source === 'runtime'
      ) {
        runtimeById.set(server.server_id || server.id, server);
      }
    }
    return [
      ...installedSkillItems(installedSkillsQuery.data ?? []),
      ...installedMcpItems(globalAliases, workspaceAliases, Array.from(runtimeById.values())),
    ];
  }, [globalMcpQuery.data, installedSkillsQuery.data, mcpServers, workspaceMcpQuery.data]);

  const categories = useMemo(() => {
    if (statusFilter === 'installed') return [];
    if (kindFilter === 'skills') return categoryList(skills);
    if (kindFilter === 'mcp') return categoryList(mcpServers);
    return [];
  }, [kindFilter, mcpServers, skills, statusFilter]);

  const filtered = useMemo(() => filterCatalog({
    kindFilter,
    statusFilter,
    query: search,
    selectedCategories,
    skills,
    mcpServers,
    plugins,
    installed,
  }), [installed, kindFilter, mcpServers, plugins, search, selectedCategories, skills, statusFilter]);

  const resultItems = useMemo(() => catalogResultItems(filtered), [filtered]);

  const installedSkillKeys = useMemo(
    () =>
      new Set(
        installed
          .filter((item) => item.kind === 'installed-skill')
          .map((item) => installedSkillKey(item.display_name)),
      ),
    [installed],
  );

  const installedMcpKeys = useMemo(
    () =>
      new Set(
        installed
          .filter((item) => item.kind === 'installed-mcp')
          .flatMap((item) => [item.display_name, item.id.split(':').pop() ?? null])
          .map(mcpInstalledKey)
          .filter((value): value is string => Boolean(value)),
      ),
    [installed],
  );

  const statusDisabled = useMemo(
    () => new Set<CatalogStatusFilter>(kindFilter === 'skills' ? [] : ['community']),
    [kindFilter],
  );

  const destinationDisabled = useMemo(
    () => new Set<RuntimeInstallDestination>(workspacePath ? [] : ['workspace']),
    [workspacePath],
  );

  const activeWarning = communityCatalogActive && trimmedCommunityQuery.length === 1
    ? 'Type at least two characters to search verified community skills.'
    : communityCatalogActive
      ? communityQuery.data?.warning ?? null
      : officialSkillsQuery.data?.warning ?? aifPluginsQuery.data?.warning ?? null;

  const activeError = statusFilter === 'installed'
    ? installedSkillsQuery.error ?? globalMcpQuery.error ?? workspaceMcpQuery.error
    : kindFilter === 'mcp'
      ? mcpQuery.error
      : kindFilter === 'plugins'
        ? aifPluginsQuery.error
        : statusFilter === 'community'
          ? communityQuery.error
          : officialSkillsQuery.error;

  const loading = statusFilter === 'installed'
    ? installedSkillsQuery.isLoading || globalMcpQuery.isLoading || workspaceMcpQuery.isLoading
    : kindFilter === 'mcp'
      ? mcpQuery.isLoading
      : kindFilter === 'plugins'
        ? aifPluginsQuery.isLoading
        : statusFilter === 'community'
          ? communityQuery.isLoading || communityQuery.isFetching
          : officialSkillsQuery.isLoading;

  function toggleCategory(category: string): void {
    setSelectedCategories((previous) => {
      const next = new Set(previous);
      if (next.has(category)) next.delete(category);
      else next.add(category);
      return next;
    });
  }

  async function refreshCatalog(): Promise<void> {
    setNotice(null);
    try {
      await refreshMutation.mutateAsync();
      setNotice({ kind: 'success', text: 'Catalog refreshed.' });
    } catch (err) {
      setNotice({ kind: 'error', text: errorText(err, 'Could not refresh catalog.') });
    }
  }

  async function installCatalogItem(item: CatalogSkillItem | CatalogMcpItem): Promise<void> {
    setNotice(null);
    setInstallingId(item.id);
    try {
      const target = item.kind === 'skill'
        ? { kind: 'skill' as const, item }
        : { kind: 'mcp-server' as const, item };
      await installMutation.mutateAsync(catalogItemToRuntimeInstallInput({ target, destination }));
      setNotice({ kind: 'success', text: `${item.display_name} installed to ${destination}.` });
    } catch (err) {
      setNotice({ kind: 'error', text: errorText(err, 'Install failed.') });
    } finally {
      setInstallingId(null);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-border/40 px-3 py-3">
        <div className="grid gap-2">
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <CatalogSegmented
                value={kindFilter}
                options={CATALOG_KIND_OPTIONS}
                ariaLabel="Catalog item type"
                onChange={(next) => {
                  setKindFilter(next);
                  if (next !== 'skills' && statusFilter === 'community') setStatusFilter('official');
                }}
              />
            </div>
            <button
              type="button"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[5px] text-muted-foreground hover:bg-muted/45 hover:text-foreground disabled:opacity-50"
              aria-label="Refresh catalog"
              title="Refresh catalog"
              disabled={refreshMutation.isPending || !runtimeUrl}
              onClick={() => void refreshCatalog()}
            >
              <RefreshCw size={13} className={refreshMutation.isPending ? 'animate-spin' : undefined} />
            </button>
          </div>
          <CatalogSegmented
            value={statusFilter}
            options={CATALOG_STATUS_OPTIONS}
            disabledValues={statusDisabled}
            ariaLabel="Catalog status"
            onChange={setStatusFilter}
          />
          <div className="relative">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="h-8 w-full rounded-[5px] border border-border bg-input pl-8 pr-2 text-[0.82em] text-input-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
              placeholder="Search catalog"
            />
          </div>
          <CatalogSegmented
            value={destination}
            options={[
              { value: 'workspace', label: 'Workspace' },
              { value: 'global', label: 'Global' },
            ]}
            disabledValues={destinationDisabled}
            ariaLabel="Install destination"
            onChange={setDestination}
          />
          {categories.length > 1 && (
            <div className="flex max-h-16 flex-wrap gap-1 overflow-y-auto">
              {categories.map((category) => {
                const selected = selectedCategories.has(category);
                return (
                  <button
                    key={category}
                    type="button"
                    className={cn(
                      'rounded-[5px] px-1.5 py-0.5 text-[0.7em] transition-colors',
                      selected ? 'bg-primary/15 text-primary' : 'bg-muted/45 text-muted-foreground hover:text-foreground',
                    )}
                    aria-pressed={selected}
                    onClick={() => toggleCategory(category)}
                  >
                    {category}
                  </button>
                );
              })}
            </div>
          )}
          {notice && <CatalogNotice kind={notice.kind} text={notice.text} />}
          {activeWarning && <CatalogNotice kind="warning" text={activeWarning} />}
          {activeError && <CatalogNotice kind="error" text={errorText(activeError, 'Catalog request failed.')} />}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {loading && resultItems.length === 0 ? (
          <PanelEmpty icon={LoaderCircle} title="Loading catalog" />
        ) : resultItems.length === 0 ? (
          <PanelEmpty icon={Package} title="No catalog results" detail="Try a different filter or search term." />
        ) : (
          <ul>
            {resultItems.map((item) => (
              item.kind === 'installed-skill' || item.kind === 'installed-mcp' ? (
                <CatalogInstalledRow key={item.id} item={item} />
              ) : (
                <CatalogItemRow
                  key={item.id}
                  item={item as CatalogItem}
                  destination={destination}
                  canInstallWorkspace={Boolean(workspacePath)}
                  installedSkillKeys={installedSkillKeys}
                  installedMcpKeys={installedMcpKeys}
                  installingId={installingId}
                  onInstall={(target) => void installCatalogItem(target)}
                />
              )
            ))}
          </ul>
        )}
      </div>
      {communityCatalogActive && (communityQuery.data?.has_more || communityPage > 0) && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/40 px-3 py-2">
          <button
            type="button"
            className="inline-flex h-7 items-center gap-1.5 rounded-[5px] px-2 text-[0.78em] text-muted-foreground hover:bg-muted/45 hover:text-foreground disabled:opacity-45"
            disabled={communityPage === 0 || communityQuery.isFetching}
            onClick={() => setCommunityPage((page) => Math.max(0, page - 1))}
          >
            <ChevronLeft size={12} />
            Prev
          </button>
          <span className="text-[0.74em] text-muted-foreground">
            Page {String(communityPage + 1)}
          </span>
          <button
            type="button"
            className="inline-flex h-7 items-center gap-1.5 rounded-[5px] px-2 text-[0.78em] text-muted-foreground hover:bg-muted/45 hover:text-foreground disabled:opacity-45"
            disabled={!communityQuery.data?.has_more || communityQuery.isFetching}
            onClick={() => setCommunityPage((page) => page + 1)}
          >
            Next
            <ChevronRight size={12} />
          </button>
        </div>
      )}
    </div>
  );
}

export function RuntimeSidePanel({
  tab,
  presentation = 'side',
  runtimeUrl,
  workspaceId,
  workspacePath,
  chatId,
  chatExtra,
  subAgentTasks,
  onRuntimeCommand,
  onTabChange,
  onClose,
}: RuntimeSidePanelProps) {
  const canLoad = Boolean(runtimeUrl && workspaceId);
  const needsChat = tab === 'todos' || tab === 'plans' || tab === 'delegated';
  const hasRequiredScope = canLoad && (!needsChat || Boolean(chatId));
  const activeMeta = TAB_META[tab];
  const isEditor = presentation === 'editor';

  return (
    <aside
      className={cn(
        'relative z-10 flex h-full min-h-0 shrink-0 flex-col bg-[var(--vscode-sideBar-background)]',
        isEditor
          ? 'w-full min-w-0 max-w-none border-0 bg-[var(--vscode-editor-background)]'
          : 'w-[min(372px,55vw)] min-w-[240px] max-w-[55vw] border-l border-border',
      )}
      aria-label="Runtime panel"
      data-testid="runtime-side-panel"
    >
      <div className="shrink-0 border-b border-border/60 px-2 py-2">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <activeMeta.Icon size={14} className="shrink-0 text-muted-foreground" />
            <span className="truncate text-[0.86em] font-semibold text-foreground">{activeMeta.label}</span>
          </div>
          {!isEditor && (
            <button
              type="button"
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[5px] text-muted-foreground hover:bg-muted/45 hover:text-foreground"
              aria-label="Close runtime panel"
              title="Close"
              onClick={onClose}
            >
              <X size={13} />
            </button>
          )}
        </div>
        <div className="flex gap-1 rounded-[6px] bg-[color-mix(in_srgb,var(--vscode-editor-background)_72%,transparent)] p-1">
          {RUNTIME_PANEL_TABS.map((panelTab) => (
            <RuntimePanelTabButton
              key={panelTab}
              tab={panelTab}
              active={panelTab === tab}
              onClick={() => onTabChange(panelTab)}
            />
          ))}
        </div>
      </div>
      <div className="min-h-0 flex-1">
        {!hasRequiredScope ? (
          <PanelEmpty icon={activeMeta.Icon} title="Runtime view unavailable" detail="Open a workspace chat before opening runtime views." />
        ) : tab === 'todos' ? (
          <TodosRuntimeView runtimeUrl={runtimeUrl} workspaceId={workspaceId} chatId={chatId} chatExtra={chatExtra} />
        ) : tab === 'plans' ? (
          <PlansRuntimeView
            runtimeUrl={runtimeUrl}
            workspaceId={workspaceId}
            chatId={chatId}
            onRuntimeCommand={onRuntimeCommand}
          />
        ) : tab === 'delegated' ? (
          <DelegatedRuntimeView subAgentTasks={subAgentTasks} />
        ) : tab === 'memory' ? (
          <MemoryRuntimeView runtimeUrl={runtimeUrl} workspaceId={workspaceId} />
        ) : tab === 'skills' ? (
          <SkillsRuntimeView runtimeUrl={runtimeUrl} workspaceId={workspaceId} />
        ) : tab === 'mcp' ? (
          <McpRuntimeView runtimeUrl={runtimeUrl} workspacePath={workspacePath} />
        ) : (
          <CatalogRuntimeView runtimeUrl={runtimeUrl} workspaceId={workspaceId} workspacePath={workspacePath} />
        )}
      </div>
    </aside>
  );
}
