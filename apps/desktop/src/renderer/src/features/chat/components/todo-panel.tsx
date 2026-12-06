import { GitBranch, ChevronDownIcon, ChevronRightIcon, CircleAlertIcon, CircleCheckIcon, CircleDashedIcon, Link2Icon, ListTodoIcon, LoaderCircleIcon } from 'lucide-react';
import { EmptyState } from '@/ui/empty-state';
import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchChatTodos } from 'cairnly-runtime-bindings/api';
import type { Todo, TodoStatus } from 'cairnly-runtime-bindings/types';
import { useChatTodos, useChatSummary } from '@/features/chat/hooks/use-stream-state';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { cn } from '@/lib/utils';
import { Progress } from '@/ui/progress';

type TodoPanelProps = {
  workspaceId: string;
  chatId: string;
};

const STATUS_ORDER: TodoStatus[] = ['in_progress', 'pending', 'blocked', 'completed'];

const STATUS_META: Record<TodoStatus, {
  labelKey: string;
  shortLabelKey: string;
  Icon: React.ComponentType<{ className?: string }>;
  iconClassName: string;
  iconWrapClassName: string;
  sectionClassName: string;
}> = {
  in_progress: {
    labelKey: 'todo_in_progress',
    shortLabelKey: 'todo_active_short',
    Icon: LoaderCircleIcon,
    iconClassName: 'text-primary',
    iconWrapClassName: 'border-primary/30 bg-primary/10',
    sectionClassName: 'border-primary/20',
  },
  pending: {
    labelKey: 'todo_pending',
    shortLabelKey: 'todo_pending_short',
    Icon: CircleDashedIcon,
    iconClassName: 'text-muted-foreground',
    iconWrapClassName: 'border-border bg-background',
    sectionClassName: 'border-border/40',
  },
  blocked: {
    labelKey: 'todo_blocked',
    shortLabelKey: 'todo_blocked_short',
    Icon: CircleAlertIcon,
    iconClassName: 'text-destructive',
    iconWrapClassName: 'border-destructive/30 bg-destructive/10',
    sectionClassName: 'border-destructive/20',
  },
  completed: {
    labelKey: 'todo_completed',
    shortLabelKey: 'todo_done_short',
    Icon: CircleCheckIcon,
    iconClassName: 'text-success',
    iconWrapClassName: 'border-success/30 bg-success/10',
    sectionClassName: 'border-success/20',
  },
};

type TodoSummary = {
  groups: Record<TodoStatus, Todo[]>;
  todoById: Map<string, Todo>;
  completedCount: number;
  completionPercent: number;
};

function summarizeTodos(todos: readonly Todo[]): TodoSummary {
  const groups: Record<TodoStatus, Todo[]> = {
    in_progress: [],
    pending: [],
    blocked: [],
    completed: [],
  };
  const todoById = new Map<string, Todo>();

  for (const todo of todos) {
    todoById.set(todo.id, todo);
    groups[todo.status].push(todo);
  }

  const completedCount = groups.completed.length;
  return {
    groups,
    todoById,
    completedCount,
    completionPercent: todos.length === 0 ? 0 : Math.round((completedCount / todos.length) * 100),
  };
}

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}

function relationLabel(todoById: Map<string, Todo>, id: string): string {
  return todoById.get(id)?.content ?? shortId(id);
}

function TodoRelationChips({ todo, todoById }: { todo: Todo; todoById: Map<string, Todo> }) {
  const { t } = useTranslation('chat');
  const parent = todo.parent_id ? relationLabel(todoById, todo.parent_id) : null;
  const dependencies = todo.depends_on.map((id) => relationLabel(todoById, id));
  if (!parent && dependencies.length === 0) return null;

  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {parent && (
        <span className="inline-flex max-w-full items-center gap-1 rounded border border-border/50 bg-muted/40 px-1.5 py-0.5 text-xs leading-4 text-muted-foreground">
          <GitBranch className="h-3 w-3 shrink-0" aria-hidden />
          <span className="truncate">{t('subtask_of', { item: parent })}</span>
        </span>
      )}
      {dependencies.length > 0 && (
        <span
          className={cn(
            'inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-0.5 text-xs leading-4',
            todo.status === 'blocked'
              ? 'border-destructive/30 bg-destructive/10 text-destructive'
              : 'border-border/50 bg-muted/40 text-muted-foreground',
          )}
        >
          <Link2Icon className="h-3 w-3 shrink-0" aria-hidden />
          <span className="truncate">{t('depends_on', { items: dependencies.join(', ') })}</span>
        </span>
      )}
    </div>
  );
}

function TodoRow({ todo, todoById }: { todo: Todo; todoById: Map<string, Todo> }) {
  const meta = STATUS_META[todo.status];
  const Icon = meta.Icon;
  const label = todo.status === 'in_progress' ? todo.active_form : todo.content;
  const showContentSubline = todo.status === 'in_progress' && todo.active_form !== todo.content;

  return (
    <li
      className={cn(
        'group flex gap-2.5 border-b border-border/30 px-3 py-2.5 last:border-b-0',
        todo.status === 'blocked' && 'bg-destructive/2.5',
        todo.status === 'completed' && 'text-muted-foreground',
      )}
    >
      <span
        className={cn(
          'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full',
          todo.status !== 'pending' && 'border',
          todo.status !== 'pending' && meta.iconWrapClassName,
        )}
      >
        <Icon
          className={cn(
            todo.status === 'pending' ? 'h-4 w-4' : 'h-3 w-3',
            meta.iconClassName,
            todo.status === 'in_progress' && 'animate-spin',
          )}
          aria-hidden
        />
      </span>
      <div className="min-w-0 flex-1">
        <div
          className={cn(
            'wrap-break-word text-sm leading-5',
            todo.status === 'completed' && 'line-through decoration-muted-foreground/40',
          )}
        >
          {label}
        </div>
        {showContentSubline && (
          <div className="mt-0.5 wrap-break-word text-xs leading-4 text-muted-foreground">
            {todo.content}
          </div>
        )}
        <TodoRelationChips todo={todo} todoById={todoById} />
      </div>
    </li>
  );
}

function TodoSection({
  status,
  todos,
  todoById,
  collapsed,
  onToggle,
}: {
  status: TodoStatus;
  todos: Todo[];
  todoById: Map<string, Todo>;
  collapsed: boolean;
  onToggle: (status: TodoStatus) => void;
}) {
  const { t } = useTranslation('chat');
  if (todos.length === 0) return null;
  const meta = STATUS_META[status];
  const Icon = meta.Icon;
  const Chevron = collapsed ? ChevronRightIcon : ChevronDownIcon;
  return (
    <section className={cn('border-t first:border-t-0', meta.sectionClassName)}>
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => onToggle(status)}
        className="sticky top-0 z-10 flex w-full items-center justify-between gap-2 border-b border-border/20 bg-background/95 px-3 py-2 text-left backdrop-blur-sm"
      >
        <h3 className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Chevron className="h-3.5 w-3.5 shrink-0" aria-hidden />
          <Icon className={cn('h-3.5 w-3.5 shrink-0', meta.iconClassName)} aria-hidden />
          <span className="truncate">{t(meta.labelKey)}</span>
        </h3>
        <span className="rounded bg-muted px-1.5 py-0.5 text-xs font-medium leading-4 text-muted-foreground">
          {todos.length}
        </span>
      </button>
      {!collapsed && (
        <ul>
          {todos.map((todo) => (
            <TodoRow key={todo.id} todo={todo} todoById={todoById} />
          ))}
        </ul>
      )}
    </section>
  );
}

function StatusSummary({ summary, total }: { summary: TodoSummary; total: number }) {
  const { t } = useTranslation('chat');
  return (
    <div className="shrink-0 border-b border-border/40 bg-card/40 px-3 py-3">
      <div className="grid grid-cols-4 overflow-hidden rounded-md border border-border/50 bg-background/60">
        {STATUS_ORDER.map((status, index) => {
          const meta = STATUS_META[status];
          const count = summary.groups[status].length;
          return (
            <div
              key={status}
              className={cn(
                'min-w-0 px-2 py-1.5',
                index < STATUS_ORDER.length - 1 && 'border-r border-border/40',
                status === 'blocked' && count > 0 && 'bg-destructive/4',
              )}
            >
              <div
                className={cn(
                  'text-sm font-semibold leading-5',
                  status === 'blocked' && count > 0 ? 'text-destructive' : 'text-foreground',
                )}
              >
                {count}
              </div>
              <div className="truncate text-xs leading-4 text-muted-foreground">
                {t(meta.shortLabelKey)}
              </div>
            </div>
          );
        })}
      </div>

      <div className="mt-3">
        <div className="mb-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{t('progress')}</span>
          <span>{summary.completionPercent}%</span>
        </div>
        <Progress value={summary.completedCount} max={total} className="h-1.5 bg-muted" />
      </div>
    </div>
  );
}

export function TodoPanel({ workspaceId, chatId }: TodoPanelProps) {
  const { t } = useTranslation('chat');
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const liveTodos = useChatTodos(workspaceId, chatId);
  const chatSummary = useChatSummary(workspaceId, chatId);
  const [apiTodos, setApiTodos] = useState<readonly Todo[]>([]);
  const [loadState, setLoadState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [collapsedSections, setCollapsedSections] = useState<Partial<Record<TodoStatus, boolean>>>({});

  useEffect(() => {
    let cancelled = false;
    setLoadState('loading');
    setApiTodos([]);

    async function loadTodos() {
      if (!runtimeUrl) throw new Error(t('runtime_not_available_workspace'));
      return fetchChatTodos(runtimeUrl, workspaceId, chatId);
    }

    void loadTodos()
      .then((todos) => {
        if (cancelled) return;
        setApiTodos(todos);
        setLoadState('ready');
      })
      .catch(() => {
        if (cancelled) return;
        setApiTodos([]);
        setLoadState('error');
      });

    return () => {
      cancelled = true;
    };
  }, [workspaceId, chatId, runtimeUrl, t]);

  const hasStreamTodoSnapshot = Array.isArray(chatSummary?.extra?.todos) || liveTodos.length > 0;
  const todos = hasStreamTodoSnapshot ? liveTodos : apiTodos;
  const summary = useMemo(() => summarizeTodos(todos), [todos]);
  const toggleSection = (status: TodoStatus) => {
    setCollapsedSections((current) => ({
      ...current,
      [status]: !current[status],
    }));
  };

  if (todos.length === 0) {
    const message = loadState === 'loading'
      ? t('loading_todos')
      : loadState === 'error'
        ? t('unable_load_todos')
        : t('no_todos_yet');
    return (
      <EmptyState icon={ListTodoIcon} title={message} />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="todo-panel">
      <StatusSummary summary={summary} total={todos.length} />

      <div className="min-h-0 flex-1 overflow-y-auto pb-10">
        {STATUS_ORDER.map((status) => (
          <TodoSection
            key={status}
            status={status}
            todos={summary.groups[status]}
            todoById={summary.todoById}
            collapsed={Boolean(collapsedSections[status])}
            onToggle={toggleSection}
          />
        ))}
      </div>
    </div>
  );
}
