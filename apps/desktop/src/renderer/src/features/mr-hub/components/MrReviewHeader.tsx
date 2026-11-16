import { useMrSpaceQuery } from '../hooks/use-mr-space-query';
import { ArrowRight } from 'lucide-react';
import { SiGitlab } from 'react-icons/si';
import { Avatar, AvatarFallback, AvatarImage } from '@/ui/avatar';
import { Badge, type BadgeProps } from '@/ui/badge';
import { Button } from '@/ui/button';
import { Card, CardDescription, CardHeader, CardTitle } from '@/ui/card';
import { Separator } from '@/ui/separator';
import { ToggleGroup, ToggleGroupItem } from '@/ui/toggle-group';
import { useActiveSpaceRuntimeUrl } from '@/providers/space-provider';
import { fetchMrApprovals, fetchMrPipelineStatus } from '../api';
import type { MrPerspective } from '../lib/mr-perspective';
import type { MergeRequestSummary } from '../types';

interface MrReviewHeaderProps {
  mr: MergeRequestSummary;
  perspective: MrPerspective;
  onPerspectiveChange: (perspective: MrPerspective) => void;
}

function buildStatus(status?: string): {
  label: string;
  variant: BadgeProps['variant'];
} {
  switch (status?.toLowerCase()) {
    case 'success':
    case 'passed':
      return { label: 'Build passing', variant: 'default' };
    case 'failed':
    case 'canceled':
      return { label: 'Build failing', variant: 'destructive' };
    case 'running':
    case 'pending':
    case 'created':
    case 'preparing':
    case 'waiting_for_resource':
      return { label: 'Build running', variant: 'secondary' };
    case 'skipped':
    case 'manual':
      return { label: `Build ${status}`, variant: 'outline' };
    default:
      return { label: 'No build', variant: 'outline' };
  }
}

function userLabel(user: { username?: string; name?: string }): string {
  return user.name ?? user.username ?? 'Reviewer';
}

function userInitials(user: { username?: string; name?: string }): string {
  return (
    userLabel(user)
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join('') || 'R'
  );
}

export function MrReviewHeader({
  mr,
  perspective,
  onPerspectiveChange,
}: MrReviewHeaderProps) {
  const runtimeUrl = useActiveSpaceRuntimeUrl();
  const pipelineQuery = useMrSpaceQuery({
    resource: ['pipeline-status', mr.project_id, mr.iid],
    queryKey: ['mr-hub', 'pipeline-status', mr.project_id, mr.iid, runtimeUrl],
    queryFn: () =>
      runtimeUrl
        ? fetchMrPipelineStatus(runtimeUrl, mr.project_id, mr.iid)
        : Promise.reject(new Error('Runtime not ready')),
    enabled: !!runtimeUrl,
    refetchInterval: 30_000,
    staleTime: 10_000,
  });
  const approvalsQuery = useMrSpaceQuery({
    resource: ['approvals', mr.project_id, mr.iid],
    queryKey: ['mr-hub', 'approvals', runtimeUrl, mr.project_id, mr.iid],
    queryFn: () =>
      runtimeUrl
        ? fetchMrApprovals(runtimeUrl, mr.project_id, mr.iid)
        : Promise.reject(new Error('Runtime not ready')),
    enabled: !!runtimeUrl,
    staleTime: 30_000,
  });
  const build = pipelineQuery.isPending && pipelineQuery.isFetching && !pipelineQuery.data
    ? ({ label: 'Checking build…', variant: 'outline' } as const)
    : !pipelineQuery.data
      ? ({ label: 'Build unavailable', variant: 'outline' } as const)
      : buildStatus(pipelineQuery.data?.latest?.status);
  const approvers =
    approvalsQuery.data?.approved_by
      ?.map((entry) => entry.user)
      .filter((user): user is NonNullable<typeof user> => Boolean(user)) ?? [];
  const approverNames = approvers.map(userLabel);
  const visibleApproverNames = approverNames.slice(0, 3);

  return (
    <Card className="shrink-0 rounded-none border-x-0 border-t-0 bg-transparent shadow-none">
      <CardHeader className="gap-3 px-4 py-4">
        <div className="flex flex-wrap items-start gap-x-5 gap-y-3">
          <div className="min-w-0 flex-1 basis-64">
            <CardTitle className="text-base leading-snug tracking-tight">
              {mr.title}
            </CardTitle>
            <CardDescription className="mt-1.5 flex flex-wrap items-center gap-x-1 gap-y-0.5 text-xs">
              <span className="font-mono">
                {mr.references?.full || `!${mr.iid}`}
              </span>
              {mr.author?.username ? (
                <span>· by {mr.author.username}</span>
              ) : null}
            </CardDescription>
          </div>

          <div className="flex max-w-full flex-wrap items-center gap-2">
            <ToggleGroup
              type="single"
              value={perspective}
              onValueChange={(value) =>
                value && onPerspectiveChange(value as MrPerspective)
              }
              size="sm"
              variant="default"
              aria-label="Merge request perspective"
            >
              <ToggleGroupItem
                value="reviewer"
                className="h-8 px-3 text-xs"
                title="Review the proposed changes"
              >
                Reviewer
              </ToggleGroupItem>
              <ToggleGroupItem
                value="creator"
                className="h-8 px-3 text-xs"
                title="Address feedback on your merge request"
              >
                Author
              </ToggleGroupItem>
            </ToggleGroup>

            <Button
              variant="outline" size="sm"
              render={<a href={mr.web_url} target="_blank" rel="noreferrer noopener" />}
            >
              <SiGitlab data-icon="inline-start" />
              Open in GitLab
            </Button>
          </div>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge variant="outline" className="max-w-full font-mono font-normal">
            <span className="truncate">{mr.source_branch}</span>
          </Badge>
          <ArrowRight className="size-3.5 shrink-0 text-muted-foreground" />
          <Badge variant="outline" className="max-w-full font-mono font-normal">
            <span className="truncate">{mr.target_branch}</span>
          </Badge>
          {mr.draft ? <Badge variant="outline">Draft</Badge> : null}

          <Separator orientation="vertical" className="mx-1 h-4" />
          <Badge
            variant={build.variant}
            title={pipelineQuery.data?.latest?.status}
          >
            {pipelineQuery.data && pipelineQuery.readOnly ? 'Saved · ' : ''}{build.label}
          </Badge>

          {approvers.length > 0 ? (
            <div
              className="flex min-w-0 items-center gap-1.5"
              aria-label={`Approved by ${approverNames.join(', ')}`}
            >
              <div className="flex shrink-0 items-center gap-1">
                {approvers.slice(0, 3).map((user, index) => (
                  <Avatar
                    key={
                      user.id ?? user.username ?? `${userLabel(user)}-${index}`
                    }
                    className="size-5"
                    title={userLabel(user)}
                  >
                    {user.avatar_url ? (
                      <AvatarImage
                        src={user.avatar_url}
                        alt={userLabel(user)}
                      />
                    ) : null}
                    <AvatarFallback className="text-2xs">
                      {userInitials(user)}
                    </AvatarFallback>
                  </Avatar>
                ))}
              </div>
              <span
                className="max-w-56 truncate text-xs text-muted-foreground"
                title={`Approved by ${approverNames.join(', ')}`}
              >
                Approved by {visibleApproverNames.join(', ')}
              </span>
              {approvers.length > 3 ? (
                <Badge variant="outline">+{approvers.length - 3}</Badge>
              ) : null}
            </div>
          ) : (
            <Badge variant="outline" className="font-normal">
              {approvalsQuery.isPending && approvalsQuery.isFetching && !approvalsQuery.data
                ? 'Checking approvals…'
                : !approvalsQuery.data
                  ? 'Approvals unavailable'
                  : 'No approvals yet'}
            </Badge>
          )}
        </div>
      </CardHeader>
    </Card>
  );
}
