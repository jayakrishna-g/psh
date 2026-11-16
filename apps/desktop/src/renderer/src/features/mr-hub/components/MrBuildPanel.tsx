import { useEffect, useMemo, useState } from 'react';
import { useMrSpaceQuery } from '../hooks/use-mr-space-query';
import { useActiveSpace } from '@/providers/space-provider';
import { useSpaceMrBuildView } from '@/features/spaces/use-space-page-view';
import {
  AlertTriangle,
  ChevronRight,
  ExternalLink,
  Loader2,
  Wrench,
} from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { Badge, type BadgeProps } from '@/ui/badge';
import { Button } from '@/ui/button';
import { ScrollArea } from '@/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { cn } from '@/lib/utils';
import { fetchMrJobLog, type MrPipelineStatus } from '../api';
import {
  buildStages,
  failingJobs,
  isFailedStatus,
  needsAttention,
  type PipelineJob,
  type PipelineStage,
} from '../lib/pipeline-stages';
import { dispatchMrLauncherAction } from '../lib/mr-launcher-events';
import { reviewSourceIdentity } from '../lib/mr-chat-identity';

function statusVariant(status?: string | null): BadgeProps['variant'] {
  if (isFailedStatus(status)) return 'destructive';
  if (status === 'success') return 'default';
  return 'secondary';
}

/**
 * One job's log, inside the app.
 *
 * Opened on demand rather than with the table: a pipeline here runs forty
 * jobs, and fetching forty logs to draw a list would be slow and pointless.
 * The failures the runtime already fetched come with their trace attached, so
 * the common case — open the red job — paints with no request at all.
 */
function JobLog({
  job,
  runtimeUrl,
  projectId,
  mrIid,
}: {
  job: PipelineJob;
  runtimeUrl: string | null;
  projectId: number;
  mrIid: number;
}) {
  const hasTrace = Boolean(job.trace);
  const query = useMrSpaceQuery({
    resource: ['job-log', projectId, mrIid, job.key],
    queryKey: ['mr-hub', 'job-log', projectId, mrIid, job.key, runtimeUrl],
    queryFn: () =>
      fetchMrJobLog(runtimeUrl!, projectId, mrIid, {
        jobId: job.jobId,
        targetUrl: job.targetUrl,
      }),
    // The eagerly-fetched trace is already the answer for the first few
    // failures; only go to the network for everything else.
    enabled: !!runtimeUrl && !hasTrace && (job.jobId != null || !!job.targetUrl),
    staleTime: 30_000,
    retry: false,
  });

  const log = job.trace ?? query.data?.log ?? null;
  const unavailable =
    job.logUnavailable
    ?? query.data?.log_unavailable
    ?? (query.isError ? (query.error as Error).message : null);
  const detail = job.failureDetail ?? query.data?.failure_detail ?? null;

  if (!hasTrace && !query.data && query.isPending && query.fetchStatus === 'fetching') {
    return (
      <p className="inline-flex items-center gap-1.5 px-3 py-2 text-xs text-muted-foreground">
        <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> Fetching the log…
      </p>
    );
  }

  if (log) {
    return (
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted/40 p-3 font-mono text-2xs leading-relaxed text-muted-foreground">
        {log}
      </pre>
    );
  }

  return (
    <div className="space-y-2 px-3 py-2">
      {detail ? (
        // Harness exposes no console API — a run's own failure message is all
        // there is, and printing it beats an empty box that reads as a bug.
        <p className="text-xs">
          <span className="text-muted-foreground">The run reported: </span>
          <span className="font-mono">{detail}</span>
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        {unavailable ?? (query.readOnly && !query.data ? 'Connect this Space to load the job log.' : 'No log for this job.')}
      </p>
      {job.webUrl ? (
        <Button
          size="sm" variant="ghost" className="h-7 px-2 text-xs"
          render={<a href={job.webUrl} target="_blank" rel="noreferrer noopener" />}
        >
          Open it on {job.provider} <ExternalLink data-icon="inline-end" aria-hidden />
        </Button>
      ) : null}
    </div>
  );
}

function JobRow({
  job,
  open,
  onToggle,
  runtimeUrl,
  projectId,
  mrIid,
}: {
  job: PipelineJob;
  open: boolean;
  onToggle: () => void;
  runtimeUrl: string | null;
  projectId: number;
  mrIid: number;
}) {
  const attention = needsAttention(job);
  return (
    <li className={cn('rounded-md border', attention ? 'border-destructive/40' : 'border-border/60')}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left hover:bg-hover"
      >
        <ChevronRight
          className={cn('h-3.5 w-3.5 shrink-0 transition-transform', open && 'rotate-90')}
          aria-hidden
        />
        <Badge variant={statusVariant(job.status)} className="shrink-0">
          {job.status ?? '—'}
        </Badge>
        <span className="min-w-0 flex-1 truncate text-sm" title={job.name}>
          {job.name}
        </span>
        {job.allowFailure ? (
          <Badge variant="outline" className="shrink-0 text-2xs font-normal">
            allowed to fail
          </Badge>
        ) : null}
        {job.failureCategory ? (
          <Badge variant="outline" className="shrink-0 text-2xs font-normal">
            {job.failureCategory}
          </Badge>
        ) : null}
        {job.provider !== 'gitlab' ? (
          <span className="shrink-0 text-2xs text-muted-foreground">{job.provider}</span>
        ) : null}
      </button>
      {open ? (
        <div className="border-t border-border/60">
          <JobLog job={job} runtimeUrl={runtimeUrl} projectId={projectId} mrIid={mrIid} />
        </div>
      ) : null}
    </li>
  );
}

function StageSection({
  stage,
  openKeys,
  onToggle,
  runtimeUrl,
  projectId,
  mrIid,
}: {
  stage: PipelineStage;
  openKeys: Set<string>;
  onToggle: (key: string) => void;
  runtimeUrl: string | null;
  projectId: number;
  mrIid: number;
}) {
  return (
    <section>
      <h3 className="mb-1.5 flex items-center gap-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {stage.name}
        {stage.failedCount > 0 ? (
          <Badge variant="destructive" className="text-2xs font-normal">
            {stage.failedCount} failing
          </Badge>
        ) : (
          <Badge variant="secondary" className="text-2xs font-normal">
            {stage.status}
          </Badge>
        )}
      </h3>
      <ul className="flex flex-col gap-1">
        {stage.jobs.map((job) => (
          <JobRow
            key={job.key}
            job={job}
            open={openKeys.has(job.key)}
            onToggle={() => onToggle(job.key)}
            runtimeUrl={runtimeUrl}
            projectId={projectId}
            mrIid={mrIid}
          />
        ))}
      </ul>
    </section>
  );
}

/**
 * The Build tab: this merge request's pipeline, stage by stage, with the logs.
 *
 * This is where CI and builds live now. They used to be a second copy on the
 * Harness tab, which meant two places to look and one of them always stale —
 * and neither of them next to the change that caused the failure.
 *
 * Whatever ran the pipeline is treated the same: GitLab's own jobs, a Jenkins
 * build behind a commit status, a Harness pipeline. The user should not have
 * to know which one this project uses in order to read why it went red.
 */
export function MrBuildPanel({
  latest,
  projectId,
  mrIid,
  reviewUrl,
  runtimeUrl,
  checkedOut = false,
}: {
  latest: NonNullable<MrPipelineStatus['latest']>;
  projectId: number;
  mrIid: number;
  reviewUrl: string;
  runtimeUrl: string | null;
  /** Whether this MR has a worktree — see the Fix button below. */
  checkedOut?: boolean;
}) {
  const stages = useMemo(() => buildStages(latest), [latest]);
  const failing = useMemo(() => failingJobs(stages), [stages]);
  const { activeSpace } = useActiveSpace();
  // Numeric pipeline IDs are instance-local. Never use a tunnel URL, token or
  // changing status/timestamp as the identity of a retained inspection.
  // Unresolved reviews can be inspected, but are not retained.
  const source = reviewSourceIdentity(reviewUrl);
  const pipelineKey = source && Number.isSafeInteger(latest.id)
    ? JSON.stringify([source, projectId, mrIid, latest.id]) : null;
  const [view, updateView] = useSpaceMrBuildView(activeSpace, pipelineKey);
  const [localKeys, setLocalKeys] = useState<string[] | null>(null);
  const firstFailure = failing[0]?.key;
  useEffect(() => {
    if (pipelineKey && !view && firstFailure) {
      // Establish the initial reading position once, without overwriting a
      // click that may already have populated the session store.
      updateView(previous => previous ?? { openJobKeys: [firstFailure] });
    }
  }, [pipelineKey, view, firstFailure, updateView]);

  // First failure open on arrival. Someone opening this tab on a red pipeline
  // wants the error, not a list of forty job names to click through. After any
  // explicit choice, refreshing data must not reopen or collapse their logs.
  const choices = pipelineKey ? view?.openJobKeys : localKeys;
  const openKeys = new Set(choices ?? (failing[0] ? [failing[0].key] : []));

  const toggle = (key: string) => {
    const next = new Set(openKeys);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    if (pipelineKey) updateView(() => ({ openJobKeys: [...next] }));
    else setLocalKeys([...next]);
  };

  return (
    <ScrollArea className="h-full px-4 py-3">
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
        <Badge variant={statusVariant(latest.status)}>{latest.status ?? 'unknown'}</Badge>
        {latest.sha ? (
          <span className="font-mono text-muted-foreground">{latest.sha.slice(0, 8)}</span>
        ) : null}
        {failing.length > 0 ? (
          <Tooltip>
            <TooltipTrigger render={<span className="ml-auto" />}>{/* A span, because a disabled button swallows the hover that
                would otherwise explain why it is disabled. */}
              <Button
                size="sm"
                className="h-7 gap-1.5 text-xs"
                disabled={!checkedOut}
                onClick={() => dispatchMrLauncherAction('pipeline')}
              >
                <Wrench className="h-3.5 w-3.5" aria-hidden />
                Fix {failing.length === 1 ? 'this failure' : `these ${failing.length} failures`}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              {checkedOut
                ? 'Opens a chat with these failures and their logs already in hand.'
                : 'Check this MR out first — a fix needs a worktree to change files in.'}
            </TooltipContent>
          </Tooltip>
        ) : null}
        {latest.web_url ? (
          <Button
            variant="ghost"
            size="sm"
            className={cn('h-7 text-xs', failing.length > 0 ? '' : 'ml-auto')}
            render={<a href={latest.web_url} target="_blank" rel="noreferrer noopener" />}
          >
            Open pipeline <ExternalLink data-icon="inline-end" aria-hidden />
          </Button>
        ) : null}
      </div>

      {stages.length === 0 ? (
        <Alert>
          <AlertTriangle />
          <AlertTitle>This pipeline reported no jobs</AlertTitle>
          <AlertDescription>
            {latest.source === 'external'
              ? 'The build runs outside GitLab and has not posted a commit status yet.'
              : 'Nothing has started yet, or the jobs are not visible to your token.'}
          </AlertDescription>
        </Alert>
      ) : (
        <div className="flex flex-col gap-4 pb-4">
          {stages.map((stage) => (
            <StageSection
              key={stage.name}
              stage={stage}
              openKeys={openKeys}
              onToggle={toggle}
              runtimeUrl={runtimeUrl}
              projectId={projectId}
              mrIid={mrIid}
            />
          ))}
        </div>
      )}
    </ScrollArea>
  );
}
