/**
 * One merge request's pipeline, grouped the way a pipeline actually runs.
 *
 * The Build tab used to render a flat table of every job with a link out to
 * GitLab, Jenkins or Harness for the log. Two things were wrong with that.
 *
 * A pipeline is stages, not a list: `test` failing after `build` succeeded is
 * a different problem from `build` failing, and a flat table makes you
 * reconstruct that ordering in your head. And a link out is the moment the
 * triage leaves the app — which is the whole thing MR Hub exists to avoid.
 *
 * So this merges the three sources GitLab can report a job through, into
 * stages, in pipeline order:
 *
 * * **GitLab jobs** — `/pipelines/:id/jobs`, which carry a real `stage`.
 * * **External builds** — Jenkins and Harness, which reach GitLab only as
 *   commit statuses and have no stage of their own, so they are grouped under
 *   the provider that ran them.
 * * **Failure details** — the same jobs again, with the log tail the runtime
 *   already fetched, merged in rather than shown as a separate list.
 */

import type {
  ExternalCiStage,
  ExternalCiStatus,
  MrPipelineStatus,
  PipelineFailureCategory,
  PipelineFailureDetail,
  PipelineJobSummary,
} from '../api';

export type PipelineJobSource = 'gitlab' | 'external';

export interface PipelineJob {
  /** Stable within one pipeline render; used as a React key and a selection id. */
  key: string;
  name: string;
  stage: string;
  status: string | null;
  source: PipelineJobSource;
  /** GitLab job id, when this is a GitLab job — the handle for its trace. */
  jobId: number | null;
  /** The external build's address, when this came from a commit status. */
  targetUrl: string | null;
  webUrl: string | null;
  finishedAt: string | null;
  allowFailure: boolean;
  /** Which system ran it: `gitlab`, `jenkins`, `harness`. */
  provider: string;
  failureCategory: PipelineFailureCategory | null;
  /** The log tail the pipeline-status call already had, if any. */
  trace: string | null;
  /** What the run reported when no console log exists (Harness). */
  failureDetail: string | null;
  /** Why the log could not be read, when it could not. */
  logUnavailable: string | null;
}

export interface PipelineStage {
  name: string;
  jobs: PipelineJob[];
  /** The worst state in the stage — what the header badge shows. */
  status: 'failed' | 'running' | 'success' | 'other';
  failedCount: number;
}

const FAILED = new Set(['failed', 'canceled', 'cancelled']);
const RUNNING = new Set(['running', 'pending', 'created', 'waiting_for_resource', 'preparing']);
const SUCCESS = new Set(['success', 'passed']);

export function isFailedStatus(status: string | null | undefined): boolean {
  return FAILED.has((status ?? '').toLowerCase());
}

/**
 * A job that someone has to do something about.
 *
 * `allow_failure` is the whole point of the distinction: a lint job marked
 * allowed-to-fail turns the pipeline yellow, not red, and listing it as a
 * failure sends people to fix something the project has already decided not
 * to care about.
 */
export function needsAttention(job: PipelineJob): boolean {
  return isFailedStatus(job.status) && !job.allowFailure;
}

function stageStatus(jobs: PipelineJob[]): PipelineStage['status'] {
  if (jobs.some(needsAttention)) return 'failed';
  if (jobs.some((job) => RUNNING.has((job.status ?? '').toLowerCase()))) return 'running';
  if (jobs.length > 0 && jobs.every((job) => SUCCESS.has((job.status ?? '').toLowerCase()))) {
    return 'success';
  }
  return 'other';
}

function detailKey(detail: PipelineFailureDetail): string {
  return detail.id != null ? `gitlab:${detail.id}` : `name:${detail.name ?? ''}`;
}

function gitlabJob(
  job: PipelineJobSummary,
  details: Map<string, PipelineFailureDetail>,
): PipelineJob {
  const detail =
    (job.id != null ? details.get(`gitlab:${job.id}`) : undefined)
    ?? details.get(`name:${job.name ?? ''}`);
  return {
    key: job.id != null ? `gitlab:${job.id}` : `gitlab:${job.stage ?? ''}:${job.name ?? ''}`,
    name: job.name ?? 'job',
    stage: job.stage?.trim() || 'other',
    status: job.status ?? null,
    source: 'gitlab',
    jobId: job.id ?? null,
    targetUrl: null,
    webUrl: job.web_url ?? null,
    finishedAt: job.finished_at ?? null,
    allowFailure: job.allow_failure === true,
    provider: 'gitlab',
    failureCategory: detail?.failure_category ?? null,
    trace: detail?.trace_tail || null,
    failureDetail: null,
    logUnavailable: null,
  };
}

function externalJob(entry: ExternalCiStatus): PipelineJob {
  const provider = entry.provider || 'external';
  const url = entry.target_url ?? entry.console_url ?? null;
  return {
    key: `external:${url ?? entry.name ?? provider}`,
    name: entry.name || provider,
    // External builds have no stage of their own. Naming the stage after the
    // system that ran it is what the GitLab UI does with these statuses, and
    // it is what the user saw in the screenshot: job `cairnly-dev-feat`, stage
    // `harness`.
    stage: provider,
    status: entry.status ?? null,
    source: 'external',
    jobId: null,
    targetUrl: entry.target_url ?? null,
    webUrl: url,
    finishedAt: entry.finished_at ?? null,
    allowFailure: entry.allow_failure === true,
    provider,
    failureCategory: entry.failure_category ?? null,
    trace: entry.trace_tail || entry.log || null,
    failureDetail: entry.failure_detail ?? null,
    logUnavailable: entry.log_unavailable ?? null,
  };
}

/**
 * Map a provider's state vocabulary onto the one the badges understand.
 *
 * Harness says `excepted` for an infrastructure fault and leaves a stage
 * `pending` when an earlier stage failed before it could start; neither word
 * means anything to `isFailedStatus`, so they are translated here rather than
 * spread through the status sets, which GitLab also uses.
 */
function externalState(state: string | undefined): string | null {
  const value = (state ?? '').toLowerCase().trim();
  if (!value) return null;
  if (value === 'excepted' || value === 'failure' || value === 'error') return 'failed';
  return value;
}

function externalStageJob(entry: ExternalCiStatus, stage: ExternalCiStage): PipelineJob {
  const provider = entry.provider || 'external';
  const url = entry.target_url ?? entry.console_url ?? null;
  const name = stage.name || 'stage';
  // The failing steps, so a collapsed stage still says why it went red.
  const stepNote = (stage.steps ?? [])
    .filter((step) => isFailedStatus(externalState(step.state ?? undefined)))
    .map((step) => `${step.name ?? 'step'}: ${step.message ?? 'failed'}`)
    .join('\n');
  const trace = stage.log || stepNote || null;
  return {
    key: `external:${url ?? provider}:${name}`,
    name,
    stage: provider,
    status: externalState(stage.state),
    source: 'external',
    jobId: null,
    targetUrl: entry.target_url ?? null,
    webUrl: url,
    finishedAt: stage.finished_at != null ? new Date(stage.finished_at).toISOString() : null,
    allowFailure: stage.allow_failure === true,
    provider,
    failureCategory: null,
    trace,
    failureDetail: stage.message && stage.message !== 'ok' ? stage.message : null,
    // Only a stage that failed and produced nothing needs explaining; a green
    // stage having no log is not a problem to report.
    logUnavailable:
      isFailedStatus(externalState(stage.state)) && !trace
        ? `No console output was returned for ${name}.`
        : null,
  };
}

/**
 * Every job on the pipeline, once each, grouped into stages.
 *
 * De-duplication matters more than it looks. The runtime builds `jenkins_jobs`
 * by *name match* over the GitLab jobs (anything containing "jenkins") and
 * then appends the real external builds to the same list — so rendering
 * `[...jobs, ...jenkins_jobs]`, which is what the tab did, showed a
 * Jenkins-triggering GitLab job twice, with two different "logs" links.
 */
export function buildStages(latest: NonNullable<MrPipelineStatus['latest']>): PipelineStage[] {
  const details = new Map<string, PipelineFailureDetail>();
  for (const detail of latest.failure_details ?? []) {
    details.set(detailKey(detail), detail);
  }

  const jobs: PipelineJob[] = [];
  const seen = new Set<string>();
  const push = (job: PipelineJob) => {
    if (seen.has(job.key)) return;
    seen.add(job.key);
    jobs.push(job);
  };

  for (const job of latest.jobs ?? []) push(gitlabJob(job, details));
  for (const entry of latest.external_statuses ?? []) {
    // A provider that reports its own stages replaces the single opaque row
    // with them. One `cairnly-dev-feat` line becomes the eleven stages that
    // actually ran, each with its state and its own log — which is the whole
    // point of triaging without leaving the app.
    const stages = entry.stages ?? [];
    if (stages.length > 0) {
      for (const stage of stages) push(externalStageJob(entry, stage));
    } else {
      push(externalJob(entry));
    }
  }

  // An external failure the runtime folded into failure_details but that never
  // appeared as a commit status (an older pipeline-status response, or a
  // bridge job with an empty trace). Without this the panel would show the
  // pipeline as red with no red job in it.
  for (const detail of latest.failure_details ?? []) {
    if (detail.id != null) continue;
    const key = `external:${detail.web_url ?? detail.name ?? ''}`;
    if (seen.has(key)) continue;
    push({
      key,
      name: detail.name ?? 'external CI',
      stage: detail.stage?.trim() || 'external',
      status: detail.status ?? 'failed',
      source: 'external',
      jobId: null,
      targetUrl: detail.web_url ?? null,
      webUrl: detail.web_url ?? null,
      finishedAt: detail.finished_at ?? null,
      allowFailure: detail.allow_failure === true,
      provider: detail.stage?.trim() || 'external',
      failureCategory: detail.failure_category ?? null,
      trace: detail.trace_tail || null,
      failureDetail: null,
      logUnavailable: null,
    });
  }

  // Pipeline order, which is the order GitLab returns jobs in. Within a stage,
  // failures first: the reason this tab is open is that something went red.
  const stages: PipelineStage[] = [];
  const index = new Map<string, PipelineStage>();
  for (const job of jobs) {
    let stage = index.get(job.stage);
    if (!stage) {
      stage = { name: job.stage, jobs: [], status: 'other', failedCount: 0 };
      index.set(job.stage, stage);
      stages.push(stage);
    }
    stage.jobs.push(job);
  }
  for (const stage of stages) {
    stage.jobs.sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)));
    stage.failedCount = stage.jobs.filter(needsAttention).length;
    stage.status = stageStatus(stage.jobs);
  }
  return stages;
}

/** Every job worth acting on, across stages, in pipeline order. */
export function failingJobs(stages: PipelineStage[]): PipelineJob[] {
  return stages.flatMap((stage) => stage.jobs.filter(needsAttention));
}

/**
 * What the agent is told about this pipeline when the user asks it to fix one.
 *
 * Handing over the failing stage, job and log tail is the difference between
 * an agent that starts working and one whose first move is a tool call to
 * fetch what the screen already had. Clipped per job so that one enormous
 * build log cannot crowd out the instructions around it.
 */
export function pipelineFailureDigest(
  stages: PipelineStage[],
  options: { maxJobs?: number; maxCharsPerJob?: number } = {},
): string | null {
  const maxJobs = options.maxJobs ?? 4;
  const maxChars = options.maxCharsPerJob ?? 4_000;
  const failing = failingJobs(stages).slice(0, maxJobs);
  if (failing.length === 0) return null;

  const blocks = failing.map((job) => {
    const header = [
      `### ${job.stage} → ${job.name}`,
      `- Ran on: ${job.provider}`,
      job.status ? `- State: ${job.status}` : null,
      job.failureCategory ? `- Looks like: ${job.failureCategory}` : null,
      job.webUrl ? `- Build: ${job.webUrl}` : null,
    ]
      .filter(Boolean)
      .join('\n');

    if (job.trace) {
      const clipped =
        job.trace.length > maxChars
          ? `… (${job.trace.length - maxChars} characters trimmed — a job fails at the end)\n${job.trace.slice(-maxChars)}`
          : job.trace;
      return `${header}\n\n\`\`\`\n${clipped}\n\`\`\``;
    }
    if (job.failureDetail) {
      return `${header}\n\n(No console log. The run reported: ${job.failureDetail})`;
    }
    return `${header}\n\n(No log was available${job.logUnavailable ? `: ${job.logUnavailable}` : ''}.)`;
  });

  return [`Failing jobs on the latest pipeline (${failing.length}):`, '', ...blocks].join('\n');
}
