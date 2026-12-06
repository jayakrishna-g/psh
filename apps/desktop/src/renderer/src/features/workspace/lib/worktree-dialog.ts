export function normalizeWorktreeDialogText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function worktreeBranchNameFromWorkspaceName(
  workspaceName: string | null | undefined,
): string {
  return normalizeWorktreeDialogText(workspaceName)
    .normalize('NFKC')
    .trim()
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * The words new worktrees are named after — `<project>-<word>`, like
 * `cairnly-grizzly` — so a name is short, memorable and says whose it is.
 */
export const WORKTREE_NAME_WORDS = [
  'alpaca', 'badger', 'beaver', 'bison', 'cobra', 'condor', 'coyote', 'crane',
  'dingo', 'dolphin', 'eagle', 'falcon', 'ferret', 'finch', 'fox', 'gazelle',
  'gecko', 'gibbon', 'grizzly', 'hare', 'hawk', 'heron', 'ibex', 'iguana',
  'jackal', 'jaguar', 'kestrel', 'kiwi', 'koala', 'linnet', 'lemur', 'llama',
  'lynx', 'magpie', 'marten', 'mole', 'moose', 'narwhal', 'newt', 'ocelot',
  'orca', 'osprey', 'otter', 'owl', 'panda', 'pelican', 'puffin', 'quail',
  'quokka', 'raven', 'robin', 'seal', 'stoat', 'tapir', 'tiger', 'toucan',
  'viper', 'vole', 'walrus', 'wolf', 'wombat', 'yak', 'zebra',
] as const;

type WorktreeSource = {
  label: string;
  worktree?: { sourceWorkspaceId?: string | null; sourceWorkspaceRoot?: string | null } | null;
};

/**
 * The project a new worktree is named after: the source itself, or — when
 * the source is already a worktree — the project it came from, so worktrees
 * of worktrees still read `<project>-…`.
 */
export function mainProjectName(
  source: WorktreeSource,
  labelOf: (workspaceId: string) => string | undefined,
): string {
  const origin = source.worktree;
  if (!origin) return source.label;
  const main = origin.sourceWorkspaceId ? labelOf(origin.sourceWorkspaceId) : undefined;
  if (main) return main;
  return origin.sourceWorkspaceRoot?.split(/[\\/]/).filter(Boolean).pop() || source.label;
}

/** `<project>-<word>` from a random word, skipping names already in use. */
export function suggestWorktreeName(
  projectName: string,
  taken: Iterable<string> = [],
  random: () => number = Math.random,
): string {
  const prefix = worktreeBranchNameFromWorkspaceName(projectName) || 'project';
  const used = new Set([...taken].map((name) => name.trim().toLocaleLowerCase()));
  const start = Math.floor(random() * WORKTREE_NAME_WORDS.length) % WORKTREE_NAME_WORDS.length;
  for (let offset = 0; offset < WORKTREE_NAME_WORDS.length; offset += 1) {
    const candidate = `${prefix}-${WORKTREE_NAME_WORDS[(start + offset) % WORKTREE_NAME_WORDS.length]}`;
    if (!used.has(candidate)) return candidate;
  }
  // Every word already taken for this project: number the first one.
  for (let count = 2; ; count += 1) {
    const candidate = `${prefix}-${WORKTREE_NAME_WORDS[start]}-${count}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** A New chat's worktree: named after its project, never after the prompt. */
export function worktreeRequestForProject(
  projectName: string,
  taken: Iterable<string> = [],
  random: () => number = Math.random,
): { workspaceName: string; branchName: string } {
  const workspaceName = suggestWorktreeName(projectName, taken, random);
  return { workspaceName, branchName: worktreeBranchNameFromWorkspaceName(workspaceName) };
}

export function worktreeBranchNameAfterWorkspaceNameChange(
  workspaceName: string | null | undefined,
  currentBranchName: string | null | undefined,
  isBranchNameEditing: boolean,
): string {
  return isBranchNameEditing
    ? normalizeWorktreeDialogText(currentBranchName)
    : worktreeBranchNameFromWorkspaceName(workspaceName);
}

export type WorktreePostCommitEffect = {
  label: string;
  run: () => void | Promise<void>;
};

/**
 * A successful main-process mutation is authoritative. Renderer cache,
 * persistence, and navigation failures must not turn that success into a
 * retryable create/delete error, so settle every follow-up independently.
 */
export async function settleWorktreePostCommitEffects(
  effects: WorktreePostCommitEffect[],
  onError: (label: string, error: unknown) => void,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  for (const effect of effects) {
    if (!isCurrent()) return;
    try {
      await effect.run();
    } catch (error) {
      try {
        onError(effect.label, error);
      } catch {
        // Diagnostics are best-effort too. A broken reporter must not prevent
        // later post-commit effects from repairing renderer state.
      }
    }
  }
}
