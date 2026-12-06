import { useEffect, useMemo, useRef, useState } from 'react';
import { useIsMutating, useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import GitlabBrand from '@thesvg/react/gitlab';
import { Loader2, RefreshCw } from 'lucide-react';
import { RuntimeGitClient } from 'cairnly-runtime-bindings/git';

import { useSpaceActionOwner } from '@/features/spaces/use-space-action-owner';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { cn } from '@/lib/utils';
import { DETAIL_ROW_ACTION_CLASS, DETAIL_ROW_CLASS, DETAIL_ROW_ICON_CLASS } from '@/ui/detail-row';
import { Alert, AlertDescription } from '@/ui/alert';
import { Button } from '@/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/ui/form-field';
import { Input } from '@/ui/input';
import { Switch } from '@/ui/switch';
import { Textarea } from '@/ui/textarea';
import { createMergeRequest, fetchGitlabProject } from '../api';
import {
  sortMergeRequests,
  useWorkspaceMrLookup,
  useWorkspaceMrOwner,
  type WorkspaceMrLookup,
  type WorkspaceMrTarget,
} from '../hooks/use-workspace-mr-lookup';
import type { MergeRequestSummary } from '../types';

/**
 * Create the branch's MR, or go to it. A small button by default; `row` lays
 * it out as rows of the chat's details card, one per open MR.
 */
export function WorkspaceMrAction({
  workspaceId,
  variant = 'button',
}: {
  workspaceId: string;
  variant?: 'button' | 'row';
}) {
  const owner = useWorkspaceMrOwner(workspaceId);
  if (!owner) return null;
  // Reconnecting retires the action/query leases below, not the user's form.
  // Only a different account, project or GitLab identity owns a new draft.
  return (
    <OwnedWorkspaceMrAction
      key={owner.key}
      workspaceId={workspaceId}
      target={owner.target}
      revision={owner.revision}
      variant={variant}
    />
  );
}

function OwnedWorkspaceMrAction({
  workspaceId,
  target,
  revision,
  variant,
}: {
  workspaceId: string;
  target: WorkspaceMrTarget;
  revision: number;
  variant: 'button' | 'row';
}) {
  const { queryClient, accountId, space, runtimeUrl, connected } = target;
  const action = useSpaceActionOwner(['workspace-mr-create', workspaceId, revision], connected);
  const navigate = useNavigate();
  const [source, setSource] = useState<WorkspaceMrLookup | null>(null);
  const dialog = useRef<WorkspaceMrLookup | null>(null);
  const dialogOpen = source !== null;
  const [targetProject, setTargetProject] = useState('');
  const [branchDraft, setTargetBranch] = useState<string | null>(null);
  const [titleDraft, setTitle] = useState<string | null>(null);
  const [description, setDescription] = useState('');
  const [draft, setDraft] = useState(false);
  const { git, viewIsCurrent, cached, lookupOptions, lookup } = useWorkspaceMrLookup(workspaceId, target, revision);
  const context = lookup.presentationData;
  const verified = connected && lookup.isSuccess && !lookup.isCachedData && !lookup.isFetching;
  const projectOptions = cached(
    ['workspace-mr-project', workspaceId, source?.projectPath],
    ['workspace-mr-project', runtimeUrl, source?.projectPath],
    () => fetchGitlabProject(runtimeUrl!, source!.projectPath),
    dialogOpen && verified,
  );
  const projectQuery = useSpaceCachedQuery({
    ...projectOptions,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const logQuery = useSpaceCachedQuery({
    ...cached(
      ['workspace-mr-title', workspaceId, source?.branch],
      ['workspace-mr-title', workspaceId, runtimeUrl, source?.branch],
      () => git.log(1),
      dialogOpen && verified,
    ),
    retry: false,
  });
  const targetBranch = branchDraft ?? projectQuery.presentationData?.default_branch ?? '';
  const title = titleDraft ?? logQuery.presentationData?.[0]?.message ?? source?.branch ?? '';
  const projectVerified =
    verified && projectQuery.isSuccess && !projectQuery.isCachedData && !projectQuery.isFetching;
  const mutationKey = ['workspace-mr-create', accountId, space!.id, workspaceId] as const;
  const pending = useIsMutating({ mutationKey, exact: true }) > 0;
  const close = () => {
    dialog.current = null;
    setSource(null);
  };
  useEffect(
    () => () => {
      dialog.current = null;
    },
    [],
  );
  const fresh = (queryKey: readonly unknown[]) => {
    const state = queryClient.getQueryState(queryKey);
    return state?.status === 'success' && state.fetchStatus === 'idle' && !state.isInvalidated;
  };
  const capture = () => {
    const lease = action.tryCapture();
    const opening = dialog.current;
    if (!lease || !opening || !viewIsCurrent() || !target.isCurrent()) return null;
    return {
      owner: lease.owner,
      isCurrent: () =>
        lease.isCurrent() && viewIsCurrent() && target.isCurrent() && dialog.current === opening,
    };
  };
  const create = useMutation({
    mutationKey,
    gcTime: 0,
    mutationFn: async ({
      lease,
      source: chosen,
      input,
    }: {
      lease: NonNullable<ReturnType<typeof capture>>;
      source: WorkspaceMrLookup;
      input: Parameters<typeof createMergeRequest>[1];
    }) => {
      const assertCurrent = () => {
        if (!lease.isCurrent())
          throw new Error('The merge request target changed. Reopen the dialog to try again.');
      };
      assertCurrent();
      const client = new RuntimeGitClient(lease.owner.runtimeUrl, workspaceId);
      const [identity, status] = await Promise.all([client.identity(), client.status()]);
      assertCurrent();
      const origin = identity?.remotes.find((remote) => remote.name === 'origin');
      if (
        !identity ||
        identity.detached ||
        identity.branch !== chosen.branch ||
        status.branch !== chosen.branch ||
        origin?.host !== chosen.gitlabHost ||
        origin.projectPath !== chosen.projectPath
      ) {
        throw new Error(
          'The repository or branch changed. Close and reopen this dialog before creating a merge request.',
        );
      }
      if (!status.hasUpstream || (status.ahead ?? 0) > 0) {
        await client.push({
          remote: 'origin',
          branch: chosen.branch,
          setUpstream: !status.hasUpstream,
        });
        assertCurrent();
      }
      return createMergeRequest(lease.owner.runtimeUrl, input);
    },
    onSuccess: (mr, { lease }) => {
      void queryClient.invalidateQueries({
        predicate: (query) =>
          Boolean(lookupOptions.meta?.spaceCache) &&
          query.meta?.spaceCache === lookupOptions.meta?.spaceCache,
      });
      if (!lease.isCurrent()) return;
      close();
      void navigate({ to: '/mr-hub', search: { project: mr.project_id, iid: mr.iid } });
    },
  });
  const canCreate =
    projectVerified &&
    !pending &&
    source?.branch === context?.branch &&
    source?.projectPath === context?.projectPath &&
    Boolean(targetProject.trim() && targetBranch.trim() && title.trim());
  const submit = () => {
    if (
      !canCreate ||
      !source ||
      !fresh(lookupOptions.queryKey) ||
      !fresh(projectOptions.queryKey) ||
      queryClient.isMutating({ mutationKey, exact: true }) > 0
    )
      return;
    const lease = capture();
    if (!lease) return;
    create.mutate({
      lease,
      source,
      input: {
        source_project_path: source.projectPath,
        source_branch: source.branch,
        target_project_path: targetProject.trim(),
        target_branch: targetBranch.trim(),
        title: title.trim(),
        description: description.trim(),
        draft,
      },
    });
  };
  const open = () => {
    if (
      !verified ||
      pending ||
      !context ||
      !viewIsCurrent() ||
      !target.isCurrent() ||
      !fresh(lookupOptions.queryKey) ||
      queryClient.isMutating({ mutationKey, exact: true }) > 0
    )
      return;
    dialog.current = context;
    setSource(context);
    setTargetProject(context.projectPath);
    setTargetBranch(null);
    setTitle(null);
    setDescription('');
    setDraft(false);
    create.reset();
  };
  const retry = () => {
    if (
      viewIsCurrent() &&
      target.isCurrent() &&
      queryClient.getQueryState(lookupOptions.queryKey)?.fetchStatus === 'idle'
    )
      void lookup.refetch();
  };
  const retryLookup = variant === 'row' ? (
    <button
      type="button"
      className={DETAIL_ROW_ACTION_CLASS}
      aria-label="Retry loading merge requests"
      disabled={!connected || lookup.isFetching}
      onClick={retry}
    >
      <RefreshCw aria-hidden className={cn(DETAIL_ROW_ICON_CLASS, 'text-muted-foreground')} />
      <span className="min-w-0 flex-1 truncate">Retry MR lookup</span>
    </button>
  ) : (
    <Button
      variant="ghost"
      size="sm"
      aria-label="Retry loading merge requests"
      disabled={!connected || lookup.isFetching}
      onClick={retry}
    >
      <RefreshCw data-icon="inline-start" /> Retry MR lookup
    </Button>
  );
  const mergeRequests = useMemo(
    () => sortMergeRequests(context?.mergeRequests),
    [context?.mergeRequests],
  );
  if (!context) {
    if (lookup.isError && connected) return retryLookup;
    // The card keeps Create MR's place while the first lookup runs, dimmed, so
    // it does not appear late beneath the user's pointer. The button stays
    // quiet: the bar shows no passing status, and it appears with the answer.
    if (variant === 'row' && lookup.isLoading) {
      return (
        <div className={cn(DETAIL_ROW_CLASS, 'opacity-50')} aria-busy data-workspace-mr-pending>
          <GitlabBrand aria-hidden className={DETAIL_ROW_ICON_CLASS} />
          <span className="min-w-0 flex-1 truncate">Create MR</span>
        </div>
      );
    }
    return null;
  }
  const openMr = (mr: MergeRequestSummary) => {
    if (viewIsCurrent())
      void navigate({ to: '/mr-hub', search: { project: mr.project_id, iid: mr.iid } });
  };

  const createHint = pending
    ? 'A merge request operation is already running for this project.'
    : !connected
      ? `Reconnect ${space!.name} to create a merge request.`
      : !verified
        ? `Verify GitLab on ${space!.name} before creating a merge request.`
        : `Create a merge request from ${space!.name}.`;

  /* Discovery stays readable offline. Only a current verified read admits a write. */
  return (
    <>
      {variant === 'row' ? (
        <>
          {mergeRequests.length === 0 ? (
            <Tooltip>
              <TooltipTrigger render={<span className="block" tabIndex={!verified || pending ? 0 : undefined} />}>
                <button
                  type="button"
                  className={DETAIL_ROW_ACTION_CLASS}
                  disabled={!verified || pending}
                  onClick={open}
                  data-workspace-mr-create
                >
                  <GitlabBrand aria-hidden className={DETAIL_ROW_ICON_CLASS} />
                  <span className="min-w-0 flex-1 truncate">Create MR</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="left">{createHint}</TooltipContent>
            </Tooltip>
          ) : (
            mergeRequests.slice(0, 3).map((mr) => (
              <button
                key={`${mr.project_id}:${mr.iid}`}
                type="button"
                className={DETAIL_ROW_ACTION_CLASS}
                onClick={() => openMr(mr)}
                title={mr.title}
                data-workspace-mr
              >
                <GitlabBrand aria-hidden className={DETAIL_ROW_ICON_CLASS} />
                <span className="min-w-0 flex-1 truncate">
                  !{mr.iid} <span className="text-muted-foreground">{mr.title}</span>
                </span>
              </button>
            ))
          )}
          {lookup.isError && connected && retryLookup}
        </>
      ) : (
      <div className="inline-flex items-center gap-1">
        {mergeRequests.length === 0 ? (
          <Tooltip>
            <TooltipTrigger render={<span tabIndex={!verified || pending ? 0 : undefined} />}>
              <Button size="sm" variant="ghost" disabled={!verified || pending} onClick={open}>
                Create MR <GitlabBrand data-icon="inline-end" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{createHint}</TooltipContent>
          </Tooltip>
        ) : mergeRequests.length === 1 ? (
          <Button size="sm" variant="ghost" onClick={() => openMr(mergeRequests[0]!)}>
            Go to MR <GitlabBrand data-icon="inline-end" />
          </Button>
        ) : (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" variant="ghost" />}>
              Go to MR <GitlabBrand data-icon="inline-end" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-w-sm">
              <DropdownMenuGroup>
                {mergeRequests.map((mr) => (
                  <DropdownMenuItem key={`${mr.project_id}:${mr.iid}`} onClick={() => openMr(mr)}>
                    <span className="truncate">
                      !{mr.iid} {mr.title}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {lookup.isError && connected && retryLookup}
      </div>
      )}
      <Dialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent className="flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-lg flex-col transition-none">
          <DialogHeader className="shrink-0">
            <DialogTitle>Create merge request</DialogTitle>
            <DialogDescription>
              Push {source?.branch} if needed, then create the MR using GitLab on {space!.name}.
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 overflow-y-auto">
            <FieldGroup>
              <Field data-disabled>
                <FieldLabel htmlFor="workspace-mr-source">Source</FieldLabel>
                <Input
                  id="workspace-mr-source"
                  value={source ? `${source.projectPath}:${source.branch}` : ''}
                  disabled
                />
              </Field>
              <Field data-disabled={pending}>
                <FieldLabel htmlFor="workspace-mr-target-project">Target project</FieldLabel>
                <Input
                  id="workspace-mr-target-project"
                  value={targetProject}
                  disabled={pending}
                  onChange={(event) => setTargetProject(event.target.value)}
                />
              </Field>
              <Field data-disabled={pending}>
                <FieldLabel htmlFor="workspace-mr-target-branch">Target branch</FieldLabel>
                <Input
                  id="workspace-mr-target-branch"
                  value={targetBranch}
                  disabled={pending}
                  onChange={(event) => setTargetBranch(event.target.value)}
                  placeholder={projectQuery.isPending ? 'Loading default branch…' : 'Target branch'}
                />
              </Field>
              <Field data-disabled={pending}>
                <FieldLabel htmlFor="workspace-mr-title">Title</FieldLabel>
                <Input
                  id="workspace-mr-title"
                  value={title}
                  disabled={pending}
                  onChange={(event) => setTitle(event.target.value)}
                />
                {logQuery.isError && (
                  <FieldDescription>
                    Could not load the latest commit title. You can enter your own title.
                  </FieldDescription>
                )}
              </Field>
              <Field data-disabled={pending}>
                <FieldLabel htmlFor="workspace-mr-description">Description</FieldLabel>
                <Textarea
                  id="workspace-mr-description"
                  value={description}
                  disabled={pending}
                  onChange={(event) => setDescription(event.target.value)}
                  rows={5}
                />
              </Field>
              <Field data-disabled={pending}>
                <div className="flex items-center justify-between gap-3">
                  <div className="flex flex-col gap-1">
                    <FieldLabel htmlFor="workspace-mr-draft">Draft</FieldLabel>
                    <FieldDescription>Mark the MR as not ready for review.</FieldDescription>
                  </div>
                  <Switch
                    id="workspace-mr-draft"
                    checked={draft}
                    disabled={pending}
                    onCheckedChange={setDraft}
                  />
                </div>
              </Field>
            </FieldGroup>
          </div>
          {projectQuery.isError && (
            <Alert variant="destructive" className="shrink-0">
              <AlertDescription>
                Could not load the GitLab project.{' '}
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!connected || projectQuery.isFetching}
                  onClick={() => {
                    if (viewIsCurrent() && target.isCurrent())
                      void projectQuery.refetch({ cancelRefetch: false });
                  }}
                >
                  Retry project
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {create.isError && (
            <Alert variant="destructive" className="shrink-0">
              <AlertDescription>{create.error.message}</AlertDescription>
            </Alert>
          )}
          <DialogFooter className="shrink-0">
            <Button variant="outline" onClick={close}>
              {pending ? 'Close' : 'Cancel'}
            </Button>
            <Button onClick={submit} disabled={!canCreate}>
              {pending && <Loader2 data-icon="inline-start" className="animate-spin" />}Create MR
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
