import type { GitShipAction, GitStatus } from '@shared/git-types';
import { notificationCopy } from '../../notifications/notification-copy';

export type GitQuickAction =
  | { kind: 'run'; label: string; action: GitShipAction; disabled: false }
  | { kind: 'open_mr'; label: string; disabled: false }
  | { kind: 'hint'; label: string; disabled: true; hint: string };

export function resolveGitQuickAction(status: GitStatus | null, isBusy: boolean, hasGitLab: boolean): GitQuickAction {
  if (isBusy) return { kind: 'hint', label: notificationCopy.git.working, disabled: true, hint: notificationCopy.git.actionInProgress };
  if (!status?.is_repo) return { kind: 'hint', label: notificationCopy.git.commit, disabled: true, hint: notificationCopy.git.notRepository };

  const hasBranch = Boolean(status.branch && status.branch !== 'HEAD');
  const hasChanges = status.files.length > 0;
  const ahead = status.ahead ?? 0;
  const behind = status.behind ?? 0;

  if (!hasBranch) {
    return { kind: 'hint', label: notificationCopy.git.commit, disabled: true, hint: notificationCopy.git.checkoutBranchFirst };
  }

  if (behind > 0 && ahead > 0) {
    return { kind: 'hint', label: notificationCopy.git.syncBranch, disabled: true, hint: notificationCopy.git.branchDiverged };
  }

  if (behind > 0) {
    return { kind: 'hint', label: notificationCopy.git.pullFirst, disabled: true, hint: notificationCopy.git.branchBehind };
  }

  if (hasChanges) {
    if (hasGitLab) {
      return { kind: 'run', label: 'Commit, push & MR', action: 'commit_push_mr', disabled: false };
    }
    return { kind: 'run', label: 'Commit & Push', action: 'commit_push', disabled: false };
  }

  if (ahead > 0) {
    if (hasGitLab) {
      return { kind: 'run', label: 'Push & Create MR', action: 'create_mr', disabled: false };
    }
    return { kind: 'run', label: 'Push', action: 'push', disabled: false };
  }

  return { kind: 'hint', label: notificationCopy.git.commit, disabled: true, hint: notificationCopy.git.noChanges };
}

/** Which of the side bar's ship actions can run, and why the push ones can't. */
export type GitShipMenuState = {
  commitPush: boolean;
  commitPushMr: boolean;
  createMr: boolean;
  /** Set when pushing is blocked, so the menu can say why. */
  pushBlockedHint: string | null;
};

/**
 * The ship menu's guards, the same ones `resolveGitQuickAction` applies: a
 * branch that is behind or has diverged would take the commit and then fail
 * the push (the runtime pushes without force), so every action that pushes
 * waits for a pull first.
 */
export function resolveGitShipMenu(
  status: { branch?: string | null; ahead?: number; behind?: number } | null | undefined,
  { canCommit, hasGitLab }: { canCommit: boolean; hasGitLab: boolean },
): GitShipMenuState {
  const onBranch = Boolean(status?.branch && status.branch !== 'HEAD');
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const pushBlockedHint = !status
    ? null
    : !onBranch
      ? notificationCopy.git.checkoutBranchFirst
      : behind > 0 && ahead > 0
        ? notificationCopy.git.branchDiverged
        : behind > 0
          ? notificationCopy.git.branchBehind
          : null;
  const canPush = Boolean(status) && !pushBlockedHint;
  return {
    commitPush: canCommit && canPush,
    commitPushMr: canCommit && canPush && hasGitLab,
    createMr: canPush && hasGitLab,
    pushBlockedHint,
  };
}
