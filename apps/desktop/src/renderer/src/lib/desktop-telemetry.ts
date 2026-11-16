/** PostHog Cloud (US). EU projects set VITE_POSTHOG_HOST=https://eu.i.posthog.com. */
export const DEFAULT_POSTHOG_HOST = 'https://us.i.posthog.com';

export type PostHogBuildEnv = {
  VITE_POSTHOG_PROJECT_TOKEN?: string;
  VITE_POSTHOG_HOST?: string;
};

export type PostHogClientConfig = { apiKey: string; apiHost: string };

/**
 * The PostHog client config baked in at build time, or `undefined` when no
 * project token was given: then analytics is off and nothing is sent.
 */
export function posthogClientConfig(env: PostHogBuildEnv | undefined): PostHogClientConfig | undefined {
  const apiKey = env?.VITE_POSTHOG_PROJECT_TOKEN?.trim();
  if (!apiKey) return undefined;
  const apiHost = env?.VITE_POSTHOG_HOST?.trim().replace(/\/+$/, '') || DEFAULT_POSTHOG_HOST;
  return { apiKey, apiHost };
}

const VERSION_PATTERN =/^\d+\.\d+\.\d+(?:-beta\.\d+|b\d+)?$/;

export function safeZodVersion(version: string | null | undefined): string | undefined {
  if (!version || version.length > 64 || !VERSION_PATTERN.test(version)) return undefined;
  return version;
}

export function desktopTelemetryProperties(version: string | null | undefined): Record<string, string> {
  const props: Record<string, string> = {};
  const safeVersion = safeZodVersion(version);

  if (safeVersion) props.zod_version = safeVersion;
  return props;
}

/** The one PostHog event a finished scheduler job run becomes. */
export const SCHEDULER_JOB_RUN_EVENT = 'scheduler_job_run';

const SCHEDULER_DURATION_METRIC = 'zod.scheduler.job.e2e_ms';
const SCHEDULER_RUN_METRIC = 'zod.scheduler.job';
const SCHEDULER_TIMED_STATUSES = new Set(['succeeded', 'failed']);
// Every status that can leave as an event: a run's outcome, or a skipped one.
const SCHEDULER_CAPTURED_STATUSES = new Set([...SCHEDULER_TIMED_STATUSES, 'unchanged']);
const SCHEDULER_JOB_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export type SchedulerMetricSample = {
  kind: string;
  name: string;
  value: number;
  tags: Record<string, string>;
  runtimeScope: 'local' | 'remote';
};

export type SchedulerMetricCapture = {
  event: string;
  properties: Record<string, string | number>;
};

/**
 * The PostHog capture for a runtime scheduler metric sample (the runtime may
 * not send telemetry itself, so it hands its job counters to the desktop), or
 * `undefined` for a sample this app does not report.
 *
 * One finished run becomes one `scheduler_job_run` event, snake_case like the
 * app's other events: a succeeded or failed run's duration sample, or an
 * unchanged skip's counter. Everything else — `started`, the outcome
 * counters a duration already covers — is dropped, and only an allowlisted
 * name, a code-defined job id, a known status and a finite number leave: a
 * remote runtime can send anything over the socket.
 */
export function schedulerMetricCapture(
  sample: SchedulerMetricSample,
): SchedulerMetricCapture | undefined {
  if (typeof sample.value !== 'number' || !Number.isFinite(sample.value)) return undefined;
  const jobId = sample.tags?.job_id;
  const status = sample.tags?.status;
  if (!jobId || !SCHEDULER_JOB_ID_PATTERN.test(jobId)) return undefined;
  if (!status || !SCHEDULER_CAPTURED_STATUSES.has(status)) return undefined;
  const properties: Record<string, string | number> = {
    job_id: jobId,
    status,
    runtime_scope: sample.runtimeScope,
  };
  if (
    sample.kind === 'histogram'
    && sample.name === SCHEDULER_DURATION_METRIC
    && SCHEDULER_TIMED_STATUSES.has(status)
  ) {
    return { event: SCHEDULER_JOB_RUN_EVENT, properties: { ...properties, duration_ms: sample.value } };
  }
  if (sample.kind === 'counter' && sample.name === SCHEDULER_RUN_METRIC && status === 'unchanged') {
    return { event: SCHEDULER_JOB_RUN_EVENT, properties };
  }
  return undefined;
}
