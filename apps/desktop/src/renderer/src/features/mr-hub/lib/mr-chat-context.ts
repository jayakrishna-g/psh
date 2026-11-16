import type { MergeRequestSummary } from '../types';

export type MrChatAction =
  | 'summarize'
  | 'summarize-overall'
  | 'summarize-files'
  | 'review'
  | 'fix'
  | 'pipeline'
  | 'rebase'
  | 'address-review'
  | 'risk-check'
  | 'approve'
  | 'custom';

export interface MrChatContext {
  projectId: number;
  iid: number;
  title: string;
  webUrl: string;
  pathWithNamespace?: string;
  sourceBranch: string;
  targetBranch: string;
  headSha?: string | null;
  draft?: boolean;
  checkoutPath?: string | null;
  /**
   * SSH host the checkout lives on (null = this machine). Present so the agent
   * prompt can say the worktree is on a remote host and that its shell/file
   * tools run there.
   */
  checkoutHost?: { id: string; label: string } | null;
  /** Optional pre-scanned Makefile/npm dev commands for the checkout root. */
  projectDevContext?: string | null;
  /**
   * Compact folder/module rollup of MR file changes (no diffs) — grounds
   * summarize prompts for large MRs.
   */
  folderRollup?: string | null;
  /**
   * The failing stages, jobs and log tails the Build tab is showing.
   *
   * Carried so the pipeline action can start from the failure instead of
   * spending its first turn fetching what the screen already had — and so it
   * still works when the log came from a system the agent's shell cannot
   * reach (Harness is only readable with the user's stored token, through the
   * runtime).
   */
  pipelineFailures?: string | null;
  /** Set once the user picks an action — hides the starter. */
  started?: boolean;
}

export function mrContextFromMr(
  mr: MergeRequestSummary,
  checkoutPath?: string | null,
  projectDevContext?: string | null,
  checkoutHost?: { id: string; label: string } | null,
): MrChatContext {
  return {
    projectId: mr.project_id,
    iid: mr.iid,
    title: mr.title,
    webUrl: mr.web_url,
    pathWithNamespace: mr.path_with_namespace,
    sourceBranch: mr.source_branch,
    targetBranch: mr.target_branch,
    headSha: mr.sha,
    draft: mr.draft,
    checkoutPath: checkoutPath ?? null,
    checkoutHost: checkoutHost ?? null,
    projectDevContext: projectDevContext ?? null,
  };
}
