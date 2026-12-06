import { runtimeResponse, isRuntimeError } from 'cairnly-runtime-bindings/api';
export { errorMessageFrom } from 'cairnly-runtime-bindings/api';
// Tiny wrapper around the local runtime's /api/mr-hub/* endpoints, which
// proxy to the cloud mr-hub via mesh-signed actor headers.

import type {
  GitlabStatus,
  HarnessStatus,
  MergeRequestChanges,
  MergeRequestSummary,
} from './types';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

// Authentication and structured errors are handled by the shared Ky hooks.
async function asJson<T>(response: Response): Promise<T> {
  return response.status === 204 ? (undefined as T) : response.json();
}

export async function fetchGitlabStatus(
  runtimeUrl: string,
): Promise<GitlabStatus> {
  return asJson<GitlabStatus>(
    await runtimeResponse(runtimeUrl, '/api/mr-hub/gitlab/status'),
  );
}

export async function saveGitlabToken(
  runtimeUrl: string,
  token: string,
  gitlabUrl?: string,
): Promise<GitlabStatus> {
  const res = await runtimeResponse(runtimeUrl, '/api/mr-hub/gitlab/token', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ token, gitlab_url: gitlabUrl }),
  });
  return asJson<GitlabStatus>(res);
}

export async function updateGitlabUrl(
  runtimeUrl: string,
  gitlabUrl: string,
): Promise<GitlabStatus> {
  const res = await runtimeResponse(runtimeUrl, '/api/mr-hub/gitlab/config', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify({ gitlab_url: gitlabUrl }),
  });
  return asJson<GitlabStatus>(res);
}

export async function deleteGitlabToken(
  runtimeUrl: string,
): Promise<{ connected: false }> {
  const res = await runtimeResponse(runtimeUrl, '/api/mr-hub/gitlab/token', {
    method: 'DELETE',
  });
  return asJson<{ connected: false }>(res);
}

export async function fetchHarnessStatus(
  runtimeUrl: string,
): Promise<HarnessStatus> {
  return asJson<HarnessStatus>(
    await runtimeResponse(runtimeUrl, '/api/mr-hub/harness/status'),
  );
}

export async function saveHarnessToken(
  runtimeUrl: string,
  token: string,
): Promise<HarnessStatus> {
  const res = await runtimeResponse(runtimeUrl, '/api/mr-hub/harness/token', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ token }),
  });
  return asJson<HarnessStatus>(res);
}

export async function deleteHarnessToken(
  runtimeUrl: string,
): Promise<{ connected: false }> {
  const res = await runtimeResponse(runtimeUrl, '/api/mr-hub/harness/token', {
    method: 'DELETE',
  });
  return asJson<{ connected: false }>(res);
}

/**
 * Fetch the caller's decrypted GitLab PAT (loopback only) so the desktop can
 * embed it in a temp MR checkout's push remote — lets the MR Hub agent push
 * fixes. Returns null if no token is connected.
 */
export async function fetchGitlabRawToken(
  runtimeUrl: string,
): Promise<string | null> {
  try {
    const response = await runtimeResponse(
      runtimeUrl,
      '/api/mr-hub/gitlab/token/raw',
    );
    const body = (await response.json()) as { token?: unknown };
    return typeof body?.token === 'string' ? body.token : null;
  } catch (error) {
    if (isRuntimeError(error) && error.status === 412) return null;
    throw error;
  }
}

export async function fetchHarnessRawToken(
  runtimeUrl: string,
): Promise<string | null> {
  try {
    const response = await runtimeResponse(
      runtimeUrl,
      '/api/mr-hub/harness/token/raw',
    );
    const body = (await response.json()) as { token?: unknown };
    return typeof body?.token === 'string' ? body.token : null;
  } catch (error) {
    if (isRuntimeError(error) && error.status === 412) return null;
    throw error;
  }
}

/**
 * Copy on-device GitLab/Harness tokens from the local runtime onto a remote
 * (SSH) runtime so MR Hub MCP tools work when the agent runs beside a
 * remote checkout.
 */
export async function syncMrHubTokensToRuntime(
  sourceRuntimeUrl: string,
  targetRuntimeUrl: string,
): Promise<void> {
  if (
    !sourceRuntimeUrl ||
    !targetRuntimeUrl ||
    sourceRuntimeUrl === targetRuntimeUrl
  ) {
    return;
  }
  const [gitlab, gitlabStatus, harness] = await Promise.all([
    fetchGitlabRawToken(sourceRuntimeUrl),
    fetchGitlabStatus(sourceRuntimeUrl).catch(() => null),
    fetchHarnessRawToken(sourceRuntimeUrl),
  ]);
  await Promise.all([
    gitlab
      ? saveGitlabToken(
          targetRuntimeUrl,
          gitlab,
          gitlabStatus?.gitlab_url ?? undefined,
        ).catch(() => null)
      : Promise.resolve(null),
    harness
      ? saveHarnessToken(targetRuntimeUrl, harness).catch(() => null)
      : Promise.resolve(null),
  ]);
}

export type MrListResponse = {
  items: MergeRequestSummary[];
  count: number;
  truncated?: boolean;
  search?: string | null;
  pages_fetched?: number;
};

export async function fetchOpenMrsBySource(
  runtimeUrl: string,
  sourceProjectPath: string,
  sourceBranch: string,
): Promise<MrListResponse> {
  const qs = new URLSearchParams({
    source_project_path: sourceProjectPath,
    source_branch: sourceBranch,
    state: 'opened',
  });
  const data = await asJson<MrListResponse>(
    await runtimeResponse(runtimeUrl, `/api/mr-hub/mr/by-source?${qs}`),
  );
  return {
    items: data.items ?? [],
    count: data.count ?? data.items?.length ?? 0,
  };
}

export type GitlabProject = {
  id: number;
  name: string;
  description?: string | null;
  web_url?: string;
  avatar_url?: string | null;
  path_with_namespace: string;
  http_url_to_repo?: string;
  ssh_url_to_repo?: string;
  default_branch?: string | null;
  visibility?: string;
  last_activity_at?: string;
};

export type GitlabProjectListResponse = {
  items: GitlabProject[];
  count: number;
  truncated?: boolean;
};

export async function fetchGitlabProjects(
  runtimeUrl: string,
): Promise<GitlabProjectListResponse> {
  const data = await asJson<GitlabProjectListResponse>(
    await runtimeResponse(runtimeUrl, '/api/mr-hub/gitlab/projects'),
  );
  return {
    items: data.items ?? [],
    count: data.count ?? data.items?.length ?? 0,
    truncated: data.truncated,
  };
}

export async function fetchGitlabProject(
  runtimeUrl: string,
  projectPath: string,
): Promise<GitlabProject> {
  const qs = new URLSearchParams({ project_path: projectPath });
  return asJson<GitlabProject>(
    await runtimeResponse(runtimeUrl, `/api/mr-hub/gitlab/project?${qs}`),
  );
}

export async function createMergeRequest(
  runtimeUrl: string,
  input: {
    source_project_path: string;
    target_project_path: string;
    source_branch: string;
    target_branch: string;
    title: string;
    description?: string;
    draft?: boolean;
  },
): Promise<MergeRequestSummary> {
  return asJson<MergeRequestSummary>(
    await runtimeResponse(runtimeUrl, '/api/mr-hub/mr', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(input),
    }),
  );
}

export async function fetchMrList(
  runtimeUrl: string,
  params: {
    scope?: string;
    state?: string;
    per_page?: number;
    search?: string;
    max_pages?: number;
  } = {},
): Promise<MrListResponse> {
  const qs = new URLSearchParams();
  if (params.scope) qs.set('scope', params.scope);
  if (params.state) qs.set('state', params.state);
  if (params.per_page) qs.set('per_page', String(params.per_page));
  if (params.search?.trim()) qs.set('search', params.search.trim());
  if (params.max_pages) qs.set('max_pages', String(params.max_pages));
  const data = await asJson<MrListResponse>(
    await runtimeResponse(
      runtimeUrl,
      `/api/mr-hub/mr/list${qs.toString() ? `?${qs}` : ''}`,
    ),
  );
  return {
    items: data.items ?? [],
    count: data.count ?? data.items?.length ?? 0,
    truncated: Boolean(data.truncated),
    search: data.search ?? null,
    pages_fetched: data.pages_fetched,
  };
}

export async function fetchMrDetail(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
): Promise<MergeRequestSummary> {
  return asJson<MergeRequestSummary>(
    await runtimeResponse(runtimeUrl, `/api/mr-hub/mr/${projectId}/${mrIid}`),
  );
}

export async function fetchMrChanges(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
): Promise<MergeRequestChanges> {
  return asJson<MergeRequestChanges>(
    await runtimeResponse(
      runtimeUrl,
      `/api/mr-hub/mr/${projectId}/${mrIid}/changes`,
    ),
  );
}

export async function fetchMrDiscussions(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
): Promise<{ items: Array<Record<string, unknown>>; count: number }> {
  return asJson(
    await runtimeResponse(
      runtimeUrl,
      `/api/mr-hub/mr/${projectId}/${mrIid}/discussions`,
    ),
  );
}

export async function postMrDiscussionReply(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
  discussionId: string,
  input: { body: string; resolve?: boolean },
): Promise<unknown> {
  const res = await runtimeResponse(
    runtimeUrl,
    `/api/mr-hub/mr/${projectId}/${mrIid}/discussions/${encodeURIComponent(discussionId)}/reply`,
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        body: input.body,
        resolve: input.resolve ?? false,
      }),
    },
  );
  return asJson<unknown>(res);
}

export async function setMrDiscussionResolved(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
  discussionId: string,
  resolved: boolean,
): Promise<unknown> {
  const res = await runtimeResponse(
    runtimeUrl,
    `/api/mr-hub/mr/${projectId}/${mrIid}/discussions/${encodeURIComponent(discussionId)}`,
    {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({ resolved }),
    },
  );
  return asJson<unknown>(res);
}

export async function postMrComment(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
  body: string,
  position?: Record<string, unknown>,
): Promise<unknown> {
  const res = await runtimeResponse(
    runtimeUrl,
    `/api/mr-hub/mr/${projectId}/${mrIid}/comments`,
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(position ? { body, position } : { body }),
    },
  );
  return asJson<unknown>(res);
}

/**
 * Post a review comment anchored to a line of the MR diff.
 *
 * `line` is the number in the changed hunk; `side` picks which side of the
 * diff it belongs to ("new" for additions, "old" for removed lines, "auto" to
 * let the server decide). When line numbers cannot be trusted — a rebased MR,
 * a collapsed hunk — pass `anchorText`, a unique substring of the line, and
 * the server locates it instead.
 */
export async function postMrInlineComment(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
  input: {
    body: string;
    filePath: string;
    line?: number | null;
    anchorText?: string | null;
    side?: 'new' | 'old' | 'auto';
  },
): Promise<unknown> {
  const res = await runtimeResponse(
    runtimeUrl,
    `/api/mr-hub/mr/${projectId}/${mrIid}/comments/inline`,
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        body: input.body,
        file_path: input.filePath,
        line: input.line ?? null,
        anchor_text: input.anchorText ?? null,
        side: input.side ?? 'auto',
      }),
    },
  );
  return asJson<unknown>(res);
}

export interface MergeResult {
  state?: string;
  merge_commit_sha?: string | null;
  detailed_merge_status?: string;
  [key: string]: unknown;
}

/**
 * Merge the MR, or queue it behind a running pipeline.
 *
 * `sha` is the head the caller believes it is merging; GitLab rejects with 409
 * if new commits landed since, which is what stops a reviewer merging work
 * they never saw. Always pass the head shown in the UI.
 */
export async function mergeMr(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
  options: {
    sha?: string | null;
    squash?: boolean;
    removeSourceBranch?: boolean;
    mergeWhenPipelineSucceeds?: boolean;
  } = {},
): Promise<MergeResult> {
  const res = await runtimeResponse(
    runtimeUrl,
    `/api/mr-hub/mr/${projectId}/${mrIid}/merge`,
    {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        sha: options.sha ?? null,
        squash: options.squash ?? null,
        should_remove_source_branch: options.removeSourceBranch ?? null,
        merge_when_pipeline_succeeds:
          options.mergeWhenPipelineSucceeds ?? false,
      }),
    },
  );
  return asJson<MergeResult>(res);
}

export interface PipelineJobSummary {
  id?: number;
  name?: string;
  stage?: string;
  status?: string;
  web_url?: string;
  finished_at?: string | null;
  allow_failure?: boolean;
}

export type PipelineFailureCategory =
  | 'lint'
  | 'typecheck'
  | 'unit_test'
  | 'integration_test'
  | 'build'
  | 'deploy'
  | 'other';

export interface PipelineFailureDetail extends PipelineJobSummary {
  failure_category?: PipelineFailureCategory;
  trace_tail?: string;
}

/**
 * An external build GitLab knows about only as a commit status.
 *
 * Jenkins and Harness pipelines arrive this way — GitLab has a name, a state
 * and a link, and the log lives on the other system. The runtime fetches it
 * with the user's own Harness token.
 */
/** One step inside an external CI stage. */
export interface ExternalCiStep {
  name?: string;
  state?: string | null;
  message?: string | null;
  started_at?: number | null;
  finished_at?: number | null;
}

/**
 * A stage of an external pipeline, as the provider itself reports it.
 *
 * A Harness commit status is a single line in GitLab — one `cairnly-dev-feat`
 * check — but the run behind it has eleven stages with their own states and
 * their own console logs. This is that breakdown.
 */
export interface ExternalCiStage {
  name?: string;
  type?: string;
  state?: string;
  message?: string | null;
  started_at?: number | null;
  finished_at?: number | null;
  /** The provider's allow-failure flag (`fallible` in Harness). */
  allow_failure?: boolean;
  /** The provider's handle for this stage's run, used to fetch its log. */
  task_uuid?: string | null;
  steps?: ExternalCiStep[];
  /** Console output, fetched for failing stages. */
  log?: string | null;
}

export interface ExternalCiStatus {
  name?: string;
  status?: string;
  description?: string;
  target_url?: string;
  console_url?: string;
  provider?: string;
  finished_at?: string | null;
  allow_failure?: boolean;
  log?: string | null;
  log_unavailable?: string;
  failure_category?: PipelineFailureCategory;
  trace_tail?: string;
  /** What the run itself reported when no console log exists. */
  failure_detail?: string | null;
  /** The run's own state, distinct from the commit status GitLab recorded. */
  pipeline_state?: string | null;
  /** The run's summary message — names the stage that failed. */
  pipeline_message?: string | null;
  /** The stages of this run, when the provider exposes them. */
  stages?: ExternalCiStage[];
}

export interface MrJobLog {
  provider?: string;
  log?: string | null;
  log_unavailable?: string;
  failure_detail?: string | null;
  job_id?: number;
  target_url?: string;
}

/**
 * One job's log, fetched when the user opens it.
 *
 * `pipeline-status` eagerly fetches the first few failures so the panel has
 * something immediately; everything else is on demand, because a pipeline can
 * have forty jobs and nobody wants forty log fetches to render a table.
 */
export async function fetchMrJobLog(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
  target: { jobId?: number | null; targetUrl?: string | null },
): Promise<MrJobLog> {
  const params = new URLSearchParams();
  if (target.jobId != null) params.set('job_id', String(target.jobId));
  else if (target.targetUrl) params.set('target_url', target.targetUrl);
  return asJson<MrJobLog>(
    await runtimeResponse(
      runtimeUrl,
      `/api/mr-hub/mr/${projectId}/${mrIid}/job-log?${params}`,
    ),
  );
}

export interface MrPipelineStatus {
  pipelines: Array<Record<string, unknown>>;
  latest: {
    id?: number;
    status?: string;
    source?: string;
    ref?: string;
    sha?: string;
    web_url?: string;
    created_at?: string;
    updated_at?: string;
    jobs: PipelineJobSummary[];
    jenkins_jobs: PipelineJobSummary[];
    failed_jobs: PipelineJobSummary[];
    failure_details?: PipelineFailureDetail[];
    external_statuses?: ExternalCiStatus[];
    primary_failure_category?: PipelineFailureCategory | null;
  } | null;
}

export async function fetchMrPipelineStatus(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
): Promise<MrPipelineStatus> {
  return asJson<MrPipelineStatus>(
    await runtimeResponse(
      runtimeUrl,
      `/api/mr-hub/mr/${projectId}/${mrIid}/pipeline-status`,
    ),
  );
}

export interface MrApprovals {
  approvals_required?: number;
  approvals_left?: number;
  approved_by?: Array<{
    user?: {
      id?: number;
      username?: string;
      name?: string;
      avatar_url?: string;
    };
  }>;
}

export async function fetchMrApprovals(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
): Promise<MrApprovals> {
  return asJson<MrApprovals>(
    await runtimeResponse(
      runtimeUrl,
      `/api/mr-hub/mr/${projectId}/${mrIid}/approvals`,
    ),
  );
}

export async function approveMr(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
): Promise<MrApprovals> {
  const res = await runtimeResponse(
    runtimeUrl,
    `/api/mr-hub/mr/${projectId}/${mrIid}/approve`,
    {
      method: 'POST',
      headers: JSON_HEADERS,
    },
  );
  return asJson<MrApprovals>(res);
}

export async function unapproveMr(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
): Promise<MrApprovals> {
  const res = await runtimeResponse(
    runtimeUrl,
    `/api/mr-hub/mr/${projectId}/${mrIid}/unapprove`,
    {
      method: 'POST',
      headers: JSON_HEADERS,
    },
  );
  return asJson<MrApprovals>(res);
}

export interface MrRiskHint {
  risky: boolean;
  signals: string[];
}

export async function fetchMrRiskHint(
  runtimeUrl: string,
  projectId: number,
  mrIid: number,
): Promise<MrRiskHint> {
  return asJson<MrRiskHint>(
    await runtimeResponse(
      runtimeUrl,
      `/api/mr-hub/mr/${projectId}/${mrIid}/risk-hint`,
    ),
  );
}
