import type {
  GitActionStep,
  GitCommitRequest,
  GitMergeRequestRequest,
  GitPushRequest,
  GitShipAction,
  GitShipRequest,
  GitShipResult,
  GitWorktree,
  WorktreeCreateRequest,
  WorktreeRemoveRequest,
} from '../../../shared/git-types.js';

/** Git authority is a registered Runtime workspace, never a native path/SSH command. */
export type GitTarget = { workspaceId: string };

export type {
  GitActionStep,
  GitCommitRequest,
  GitMergeRequestRequest,
  GitPushRequest,
  GitShipAction,
  GitShipRequest,
  GitShipResult,
  GitWorktree,
  WorktreeCreateRequest,
  WorktreeRemoveRequest,
};
