// Type shapes from the GitLab REST API for the bits the MR Hub UI needs.
// Only the fields we actually read — everything else stays `unknown`.

export interface GitlabUser {
  id: number;
  username: string;
  name?: string;
  avatar_url?: string;
}

export interface MergeRequestSummary {
  id: number;
  iid: number;
  project_id: number;
  title: string;
  description?: string | null;
  state: string;
  draft?: boolean;
  /**
   * Head commit of the source branch. Passed to the merge call so GitLab
   * rejects the merge (409) if new commits landed after the reviewer looked.
   * Only present on the MR *detail* response, not the list.
   */
  sha?: string | null;
  web_url: string;
  source_branch: string;
  target_branch: string;
  author?: GitlabUser | null;
  references?: { full?: string; relative?: string; short?: string };
  labels?: string[];
  created_at: string;
  updated_at: string;
  // Surfaced by mr-hub for "Checkout locally":
  http_url_to_repo?: string;
  ssh_url_to_repo?: string;
  default_branch?: string;
  path_with_namespace?: string;
}

export interface MergeRequestChange {
  old_path: string;
  new_path: string;
  diff: string;
  new_file?: boolean;
  renamed_file?: boolean;
  deleted_file?: boolean;
}

export interface DiffRefs {
  base_sha: string;
  head_sha: string;
  start_sha: string;
}

export interface MergeRequestChanges extends MergeRequestSummary {
  changes: MergeRequestChange[];
  changes_count?: string | number;
  diff_refs?: DiffRefs | null;
}

export interface GitlabStatus {
  connected: boolean;
  username?: string | null;
  email?: string | null;
  validation_error?: string | null;
  last_used_at?: string | null;
  gitlab_url?: string | null;
}

/** Same shape as GitlabStatus — stored Harness API token for CI log fetch. */
export type HarnessStatus = GitlabStatus;
