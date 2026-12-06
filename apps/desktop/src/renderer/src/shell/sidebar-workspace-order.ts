import type { DesktopWorkspaceSummary } from '@shared/workspace-types';
import type { SidebarWorkspaceSortMode } from '@/state/sidebar-ui-store';

export type SidebarWorkspaceSummary = DesktopWorkspaceSummary;
export type SidebarWorkspaceGroupSortModes = {
  pinned: SidebarWorkspaceSortMode;
  exploration: SidebarWorkspaceSortMode;
  mrHubLocal: SidebarWorkspaceSortMode;
  local: SidebarWorkspaceSortMode;
};

export type SidebarRemoteWorkspaceSummary = {
  label: string;
  createdAt: string;
  updatedAt: string;
};

const EXPLORATION_WORKSPACE_LABEL_RE = /^Exploration(?:\s+\d+)?$/i;

export function isWorkspaceGitWorktree(workspace: SidebarWorkspaceSummary): boolean {
  return Boolean(workspace.worktree || workspace.git_identity?.isWorktree);
}

export function isExplorationWorkspace(workspace: SidebarWorkspaceSummary): boolean {
  if (isWorkspaceGitWorktree(workspace)) return false;
  if (workspace.exploration_category !== undefined) {
    return workspace.exploration_category !== null;
  }

  const rootSegments = workspace.workspace_root
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean);

  return (
    rootSegments.includes('.cairnly-workspaces') ||
    EXPLORATION_WORKSPACE_LABEL_RE.test(workspace.label.trim())
  );
}

function workspaceTimeValue(...values: Array<string | null | undefined>): number {
  for (const value of values) {
    if (!value) continue;
    const timestamp = new Date(value).getTime();
    if (!Number.isNaN(timestamp)) return timestamp;
  }
  return 0;
}

function compareLabels(left: string, right: string): number {
  return left.localeCompare(right, undefined, { sensitivity: 'base' });
}

function sortSidebarItems<T>(
  items: T[],
  sortMode: SidebarWorkspaceSortMode,
  getLabel: (item: T) => string,
  getRecentTime: (item: T) => number,
  getCreatedTime: (item: T) => number,
): T[] {
  const next = [...items];
  return next.sort((left, right) => {
    if (sortMode === 'recent') {
      return getRecentTime(right) - getRecentTime(left)
        || compareLabels(getLabel(left), getLabel(right));
    }

    if (sortMode === 'created') {
      return getCreatedTime(right) - getCreatedTime(left)
        || compareLabels(getLabel(left), getLabel(right));
    }

    return compareLabels(getLabel(left), getLabel(right));
  });
}

export function sortWorkspacesForSidebar(
  items: SidebarWorkspaceSummary[],
  sortMode: SidebarWorkspaceSortMode,
): SidebarWorkspaceSummary[] {
  return sortSidebarItems(
    items,
    sortMode,
    (workspace) => workspace.label ?? '',
    (workspace) => workspaceTimeValue(
      workspace.last_updated_at,
      workspace.updated_at,
      workspace.last_seen_at,
      workspace.created_at,
    ),
    (workspace) => workspaceTimeValue(
      workspace.created_at,
      workspace.updated_at,
      workspace.last_updated_at,
    ),
  );
}

export function sortRemoteWorkspacesForSidebar<T extends SidebarRemoteWorkspaceSummary>(
  items: T[],
  sortMode: SidebarWorkspaceSortMode,
): T[] {
  return sortSidebarItems(
    items,
    sortMode,
    (workspace) => workspace.label,
    (workspace) => workspaceTimeValue(workspace.updatedAt, workspace.createdAt),
    (workspace) => workspaceTimeValue(workspace.createdAt, workspace.updatedAt),
  );
}

/** What the flat Projects list needs to order a chat. */
export type SidebarChatOrderItem = {
  chat: { title?: string | null; updated_at?: string; created_at?: string };
  pinned: boolean;
};

/**
 * Chats for the flat Projects list: pinned first, then by the Projects sort —
 * last activity, creation, or title (an untitled chat sorts as the row reads,
 * "New chat").
 */
export function sortChatsForSidebar<T extends SidebarChatOrderItem>(
  items: T[],
  sortMode: SidebarWorkspaceSortMode,
): T[] {
  const order = (list: T[]) => sortSidebarItems(
    list,
    sortMode,
    (item) => item.chat.title?.trim() || 'New chat',
    (item) => workspaceTimeValue(item.chat.updated_at, item.chat.created_at),
    (item) => workspaceTimeValue(item.chat.created_at, item.chat.updated_at),
  );
  return [
    ...order(items.filter((item) => item.pinned)),
    ...order(items.filter((item) => !item.pinned)),
  ];
}

/** What grouping reads from a project: where its repository keeps its shared Git data. */
export type SidebarRepositoryFacts = {
  id: string;
  /** Set when Cairnly created the worktree. */
  worktree?: { gitCommonDir?: string | null } | null;
  /** The last Git identity observed, which also covers worktrees made outside Cairnly. */
  identity?: { gitCommonDir?: string | null; isWorktree?: boolean } | null;
};

export type SidebarRepositoryGroup<T> = {
  /** The repository's shared Git directory, or the project's id when it has none we know of. */
  key: string;
  /** The main checkout first when it is listed, then its worktrees in list order. */
  projects: T[];
  /** The repository's main checkout, when it is one of the projects. */
  main: T | null;
  /** One of its projects is pinned. */
  pinned: boolean;
};

function repositoryKey(facts: SidebarRepositoryFacts): string {
  const commonDir = facts.worktree?.gitCommonDir || facts.identity?.gitCommonDir;
  return commonDir ? `repo:${commonDir.replace(/[\\/]+$/, '')}` : `project:${facts.id}`;
}

function isWorktreeFacts(facts: SidebarRepositoryFacts): boolean {
  return Boolean(facts.worktree || facts.identity?.isWorktree);
}

/**
 * Gathers each repository's projects: the main checkout and its worktrees,
 * in the order `ordered` already has, main checkout first. A repository sits
 * where its first project did, so the sort still decides, except by name,
 * where it files under its main checkout's name. Groups holding a pinned
 * project come first. A project with no worktrees is a group of one.
 */
export function groupProjectsByRepository<T>(
  ordered: readonly T[],
  sortMode: SidebarWorkspaceSortMode,
  factsOf: (project: T) => SidebarRepositoryFacts,
  isPinned: (project: T) => boolean = () => false,
): SidebarRepositoryGroup<T>[] {
  const found = new Map<string, { members: T[]; first: number }>();
  ordered.forEach((project, index) => {
    const key = repositoryKey(factsOf(project));
    const group = found.get(key);
    if (group) group.members.push(project);
    else found.set(key, { members: [project], first: index });
  });
  return [...found.entries()]
    .map(([key, { members, first }]) => {
      const main = members.find((member) => !isWorktreeFacts(factsOf(member))) ?? null;
      return {
        key,
        projects: main ? [main, ...members.filter((member) => member !== main)] : members,
        main,
        pinned: members.some(isPinned),
        rank: sortMode === 'name' && main ? ordered.indexOf(main) : first,
      };
    })
    .sort((left, right) => Number(right.pinned) - Number(left.pinned) || left.rank - right.rank)
    .map(({ rank: _rank, ...group }) => group);
}

/**
 * What a repository's section is called: its main checkout's name, or, when
 * only worktrees of it are listed, the folder that holds its shared .git.
 */
export function repositoryGroupTitle<T extends { label: string }>(
  group: Pick<SidebarRepositoryGroup<T>, 'main' | 'projects'>,
  factsOf: (project: T) => SidebarRepositoryFacts,
): string {
  if (group.main) return group.main.label;
  const first = group.projects[0];
  if (!first) return '';
  const facts = factsOf(first);
  const commonDir = (facts.worktree?.gitCommonDir || facts.identity?.gitCommonDir || '').replace(/[\\/]+$/, '');
  const checkout = commonDir.replace(/[\\/]\.git$/, '');
  return checkout.split(/[\\/]/).filter(Boolean).pop() || first.label;
}

/**
 * Workspaces created from an MR Hub checkout.
 *
 * Local checkouts land under `…/mr-checkouts/wt/<project>-<iid>`; remote
 * (SSH) checkouts use the same suffix beneath the remote home, so a
 * single path test covers both.
 */
export function isMrHubCheckoutWorkspace(workspace: SidebarWorkspaceSummary): boolean {
  return workspace.workspace_root.replace(/\\/g, '/').includes('/mr-checkouts/wt/');
}

export function groupAndSortWorkspacesForSidebar(
  items: SidebarWorkspaceSummary[],
  sortModes: SidebarWorkspaceGroupSortModes,
  pinnedWorkspaceIds: ReadonlySet<string>,
): {
  noProjectWorkspaces: SidebarWorkspaceSummary[];
  pinnedWorkspaces: SidebarWorkspaceSummary[];
  explorationWorkspaces: SidebarWorkspaceSummary[];
  mrHubLocalWorkspaces: SidebarWorkspaceSummary[];
  localWorkspaces: SidebarWorkspaceSummary[];
} {
  const noProjectWorkspaces: SidebarWorkspaceSummary[] = [];
  const pinnedWorkspaces: SidebarWorkspaceSummary[] = [];
  const explorationWorkspaces: SidebarWorkspaceSummary[] = [];
  const mrHubLocalWorkspaces: SidebarWorkspaceSummary[] = [];
  const localWorkspaces: SidebarWorkspaceSummary[] = [];

  for (const workspace of items) {
    if (workspace.is_projectless) {
      noProjectWorkspaces.push(workspace);
    } else if (pinnedWorkspaceIds.has(workspace.id)) {
      pinnedWorkspaces.push(workspace);
    } else if (isExplorationWorkspace(workspace)) {
      explorationWorkspaces.push(workspace);
    } else if (isMrHubCheckoutWorkspace(workspace)) {
      mrHubLocalWorkspaces.push(workspace);
    } else {
      localWorkspaces.push(workspace);
    }
  }

  return {
    noProjectWorkspaces: sortWorkspacesForSidebar(noProjectWorkspaces, 'recent'),
    pinnedWorkspaces: sortWorkspacesForSidebar(pinnedWorkspaces, sortModes.pinned),
    explorationWorkspaces: sortWorkspacesForSidebar(explorationWorkspaces, sortModes.exploration),
    mrHubLocalWorkspaces: sortWorkspacesForSidebar(mrHubLocalWorkspaces, sortModes.mrHubLocal),
    localWorkspaces: sortWorkspacesForSidebar(localWorkspaces, sortModes.local),
  };
}
