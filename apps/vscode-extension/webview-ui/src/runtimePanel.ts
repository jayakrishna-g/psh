import type { PlanSummaryResponse } from 'cairnly-runtime-bindings/api';
import type { SubAgentTask } from 'cairnly-runtime-bindings/structured';
import type { Todo, TodoStatus, WorkspaceMemoryFileItem } from 'cairnly-runtime-bindings/types';
import type { RuntimePanelViewId } from '../../shared/protocol';

export type RuntimePanelTab = RuntimePanelViewId;

export const RUNTIME_PANEL_TABS: RuntimePanelTab[] = ['todos', 'plans', 'delegated', 'memory', 'skills', 'mcp', 'catalog'];

export const RUNTIME_PANEL_LABELS: Record<RuntimePanelTab, string> = {
  todos: 'Todos',
  plans: 'Plans',
  delegated: 'Tasks',
  memory: 'Memory',
  skills: 'Skills',
  mcp: 'MCP',
  catalog: 'Marketplace',
};

export const TODO_STATUS_ORDER: TodoStatus[] = ['in_progress', 'pending', 'blocked', 'completed'];

export type TodoSummary = {
  groups: Record<TodoStatus, Todo[]>;
  completedCount: number;
  completionPercent: number;
  total: number;
};

export function isRuntimePanelTab(value: string): value is RuntimePanelTab {
  return value === 'todos'
    || value === 'plans'
    || value === 'delegated'
    || value === 'memory'
    || value === 'skills'
    || value === 'mcp'
    || value === 'catalog';
}

export type DelegatedTaskSummary = {
  runningCount: number;
  stoppedCount: number;
  completedCount: number;
  failedCount: number;
  totalToolCalls: number;
  completedToolCalls: number;
  failedToolCalls: number;
};

export function summarizeDelegatedTasks(tasks: readonly SubAgentTask[]): DelegatedTaskSummary {
  let runningCount = 0;
  let stoppedCount = 0;
  let completedCount = 0;
  let failedCount = 0;
  let totalToolCalls = 0;
  let completedToolCalls = 0;
  let failedToolCalls = 0;

  for (const task of tasks) {
    if (task.status === 'completed') completedCount += 1;
    else if (task.status === 'error') failedCount += 1;
    // A task settled when its parent turn ended is not running.
    else if (task.status === 'aborted') stoppedCount += 1;
    else runningCount += 1;

    totalToolCalls += task.toolCalls.length;
    for (const call of task.toolCalls) {
      if (call.state === 'completed') completedToolCalls += 1;
      if (call.state === 'error') failedToolCalls += 1;
    }
  }

  return {
    runningCount,
    stoppedCount,
    completedCount,
    failedCount,
    totalToolCalls,
    completedToolCalls,
    failedToolCalls,
  };
}

export function summarizeTodos(todos: readonly Todo[]): TodoSummary {
  const groups: Record<TodoStatus, Todo[]> = {
    in_progress: [],
    pending: [],
    blocked: [],
    completed: [],
  };

  for (const todo of todos) {
    groups[todo.status].push(todo);
  }

  const completedCount = groups.completed.length;
  return {
    groups,
    completedCount,
    completionPercent: todos.length === 0 ? 0 : Math.round((completedCount / todos.length) * 100),
    total: todos.length,
  };
}

export function coerceTodosFromExtra(extra: Record<string, unknown> | null | undefined): Todo[] {
  const rawTodos = extra?.todos;
  if (!Array.isArray(rawTodos)) return [];

  return rawTodos.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return [];
    const candidate = raw as Record<string, unknown>;
    if (
      typeof candidate.id !== 'string'
      || typeof candidate.content !== 'string'
      || !isTodoStatus(candidate.status)
    ) {
      return [];
    }
    return [{
      id: candidate.id,
      content: candidate.content,
      status: candidate.status,
      active_form: typeof candidate.active_form === 'string'
        ? candidate.active_form
        : candidate.content,
      parent_id: typeof candidate.parent_id === 'string' ? candidate.parent_id : null,
      depends_on: Array.isArray(candidate.depends_on)
        ? candidate.depends_on.filter((value): value is string => typeof value === 'string')
        : [],
    }];
  });
}

function isTodoStatus(value: unknown): value is TodoStatus {
  return value === 'pending' || value === 'in_progress' || value === 'completed' || value === 'blocked';
}

export function latestPlanSlug(plans: readonly PlanSummaryResponse[]): string | null {
  if (plans.length === 0) return null;
  return plans.find((plan) => plan.is_active)?.slug ?? plans[plans.length - 1].slug;
}

export function stripLeadingPlanHeadings(content: string): string {
  const lines = content.split('\n');
  let index = 0;
  while (index < lines.length) {
    const trimmed = lines[index].trim();
    if (trimmed === '' || trimmed.startsWith('# ')) {
      index += 1;
      continue;
    }
    break;
  }
  return lines.slice(index).join('\n');
}

export function buildPlanAcceptCommand(slug: string | null | undefined): string | null {
  const trimmed = slug?.trim();
  return trimmed ? `/plan accept ${trimmed}` : null;
}

export function buildPlanFeedbackCommand(
  slug: string | null | undefined,
  feedback: string,
): string | null {
  const trimmedSlug = slug?.trim();
  const trimmedFeedback = feedback.trim();
  return trimmedSlug && trimmedFeedback
    ? `/plan feedback ${trimmedSlug} ${trimmedFeedback}`
    : null;
}

export function memoryDisplayName(item: WorkspaceMemoryFileItem): string {
  return item.name || item.path.replace(/\.md$/, '') || 'Memory';
}

const MEMORY_INDEX_PATH = 'MEMORY.md';

function safeMemoryTreeName(value: string): string {
  return value.replace(/[\\/]/g, ' / ').trim() || 'Memory';
}

export type MemoryIndexEntry = {
  path: string;
  label: string;
  detail: string | null;
  badge: string | null;
};

export type MemoryIndexGroup = {
  id: 'index' | 'memories';
  label: string;
  entries: MemoryIndexEntry[];
};

export function memoryIndexEntry(item: WorkspaceMemoryFileItem): MemoryIndexEntry {
  const isIndex = item.path === MEMORY_INDEX_PATH;
  const label = isIndex
    ? 'Index'
    : safeMemoryTreeName(item.name || item.path.replace(/\.md$/, ''));
  const detail = item.description?.trim() || (isIndex ? 'Workspace memory overview' : item.path);
  return {
    path: item.path,
    label,
    detail,
    badge: item.type?.slice(0, 1).toUpperCase() ?? null,
  };
}

export function memoryIndexGroups(files: readonly WorkspaceMemoryFileItem[]): MemoryIndexGroup[] {
  const indexEntries: MemoryIndexEntry[] = [];
  const memoryEntries: MemoryIndexEntry[] = [];

  for (const file of files) {
    const entry = memoryIndexEntry(file);
    if (file.path === MEMORY_INDEX_PATH) {
      indexEntries.push(entry);
    } else {
      memoryEntries.push(entry);
    }
  }

  return [
    indexEntries.length > 0
      ? { id: 'index' as const, label: 'Index', entries: indexEntries }
      : null,
    memoryEntries.length > 0
      ? { id: 'memories' as const, label: 'Collected memories', entries: memoryEntries }
      : null,
  ].filter((group): group is MemoryIndexGroup => Boolean(group));
}

export function localMemoryPathFromHref(href: string): string | null {
  const rawPath = href.split('#')[0]?.trim();
  if (!rawPath || /^[a-z][a-z0-9+.-]*:/i.test(rawPath)) return null;
  try {
    return decodeURIComponent(rawPath).replace(/^\.?\//, '');
  } catch {
    return rawPath.replace(/^\.?\//, '');
  }
}

export function normalizeMemoryMarkdownLinks(markdown: string, knownPaths: ReadonlySet<string>): string {
  return markdown.replace(/\]\(([^)\s]+)(#[^)]+)?\)/g, (match, href: string, hash = '') => {
    const path = localMemoryPathFromHref(href);
    if (!path || !knownPaths.has(path) || href.startsWith('./') || href.startsWith('/')) {
      return match;
    }
    return `](./${path}${hash})`;
  });
}

export type McpConfigRow = {
  name: string;
  details: string | null;
};

function cleanText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function mcpConfigRows(servers: Record<string, unknown> | null | undefined): McpConfigRow[] {
  return Object.entries(servers ?? {})
    .map(([name, entry]) => {
      if (!entry || typeof entry !== 'object') {
        return { name, details: null };
      }
      const record = entry as Record<string, unknown>;
      return {
        name,
        details: [
          cleanText(record.transport),
          cleanText(record.command),
          cleanText(record.url) ?? cleanText(record.endpoint_url),
        ].filter(Boolean).join(' ') || null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function scopeLabel(scope: string | null | undefined): string {
  if (scope === 'workspace') return 'workspace';
  if (scope === 'global') return 'global';
  if (scope === 'default') return 'default';
  return 'unknown';
}
