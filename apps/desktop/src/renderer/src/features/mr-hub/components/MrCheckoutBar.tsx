import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, FolderOpen, Loader2, Trash2 } from 'lucide-react';
import { Button } from '@/ui/button';
import { Alert, AlertDescription } from '@/ui/alert';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/ui/card';
import { rpc } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import { useActiveSpace } from '@/providers/space-provider';
import { fetchGitlabRawToken } from '../api';
import type { MergeRequestSummary } from '../types';
import { useMrActionOwner } from '../hooks/use-mr-action-owner';
import { normalizeWorkspaceGitRemote } from '@shared/workspace-git';
import {
  resolveMrWorkspace,
  type MrWorkspaceCandidate,
  type MrWorkspaceResolution,
} from '../lib/mr-workspace-resolution';

const EMPTY_ITEMS: never[] = [];

interface MrCheckoutBarProps {
  mr: MergeRequestSummary;
  /**
   * Notified with the MR's worktree path once it's checked out (null
   * otherwise). The agent launcher uses this to root its chat at the checkout.
   *
   * ``hostId`` is the SSH host the checkout lives on, or null for this
   * machine — the launcher needs it to register the workspace on the right
   * runtime.
   */
  onCheckoutPathChange?: (path: string | null, host?: { id: string; label: string } | null) => void;
}

interface CheckoutInfo {
  checkoutId?: string;
  warnings?: string[];
  worktreePath: string;
  fetchedFrom: 'mr-ref' | 'source-branch';
  /** null when the checkout lives on this machine. */
  hostId: string | null;
  source: 'checkout' | 'workspace' | 'worktree';
  workspaceId?: string;
  workspaceLabel?: string;
}

function checkoutInfoForWorkspace(workspace: MrWorkspaceCandidate): CheckoutInfo {
  return {
    worktreePath: workspace.workspaceRoot,
    fetchedFrom: 'source-branch',
    hostId: workspace.hostId ?? null,
    source: 'workspace',
    workspaceId: workspace.id,
    workspaceLabel: workspace.label,
  };
}

export function MrCheckoutBar({ mr, onCheckoutPathChange }: MrCheckoutBarProps) {
  const { activeSpace, runtimeUrl } = useActiveSpace();
  const { capture, tryCapture, enabled, key: ownerKey } = useMrActionOwner(['checkout', mr.project_id, mr.iid, mr.http_url_to_repo, mr.source_branch]);
  const queryClient = useQueryClient();
  const [info, setInfo] = useState<CheckoutInfo | null>(null);
  const [resolution, setResolution] = useState<MrWorkspaceResolution>({
    kind: 'checkout',
  });
  const targetHostId = activeSpace.hostId ?? undefined;
  const [probing, setProbing] = useState(true);
  const { data: localWorkspaceData } = useWorkspaces();
  const localWorkspaces = useMemo(() => activeSpace.kind === 'local'
    ? (localWorkspaceData ?? EMPTY_ITEMS).filter(workspace => activeSpace.workspaceIds.includes(workspace.id))
    : EMPTY_ITEMS, [activeSpace.kind, activeSpace.workspaceIds, localWorkspaceData]);

  const { data: remoteHostData } = useQuery({
    queryKey: ['mr-workspace-remote-hosts', ownerKey],
    queryFn: () => rpc.listRemoteHosts(),
    enabled: enabled && activeSpace.kind === 'ssh',
    staleTime: 30_000,
  });
  const remoteHosts = useMemo(() => activeSpace.kind === 'ssh'
    ? (remoteHostData ?? EMPTY_ITEMS).filter((host) => host.id === activeSpace.hostId)
    : EMPTY_ITEMS, [activeSpace.kind, activeSpace.hostId, remoteHostData]);

  const remoteHostIds = targetHostId ? [targetHostId] : [];

  const probeGenRef = useRef(0);
  const targetHostIdRef = useRef(targetHostId);

  useEffect(() => {
    targetHostIdRef.current = targetHostId;
  }, [targetHostId]);

  useEffect(() => {
    const host =
      info?.hostId != null
        ? {
            id: info.hostId,
            label: activeSpace.name,
          }
        : null;
    onCheckoutPathChange?.(info?.worktreePath ?? null, host);
  }, [info, activeSpace.name, onCheckoutPathChange]);

  useEffect(() => {
    setInfo(null);
    setResolution({ kind: 'checkout' });
    setProbing(true);
  }, [ownerKey]);

  // Resolve the MR against live Runtime repository identities:
  // existing branch workspace → repository worktree → isolated checkout.
  useEffect(() => {
    const gen = ++probeGenRef.current;
    if (!enabled) return;
    // A pushed endpoint can supersede a scheduled effect before React commits
    // its replacement. Read-only discovery should wait for that render, not
    // throw through the page's error boundary.
    const lease = tryCapture();
    if (!lease) return;
    const isCurrent = () => gen === probeGenRef.current && lease.isCurrent();
    const preferredHostId = targetHostId;

    (async () => {
      setProbing(true);
      try {
        const connectedRemoteWorkspaces = remoteHosts.flatMap((host) =>
          host.connected ? host.workspaces.map((workspace) => ({ host, workspace })) : [],
        );
        const workspaceIds = [
          ...localWorkspaces.map((workspace) => workspace.id),
          ...connectedRemoteWorkspaces.map(({ workspace }) => workspace.id),
        ];
        const refreshed = await rpc.refreshWorkspaceGitIdentities(workspaceIds);
        if (!isCurrent()) return;

        const candidates: MrWorkspaceCandidate[] = [
          ...localWorkspaces.map((workspace) => {
            const gitIdentity = refreshed[workspace.id] ?? null;
            return {
              id: workspace.id,
              label: workspace.label,
              workspaceRoot: workspace.workspace_root,
              kind: 'local' as const,
              updatedAt: workspace.updated_at ?? '',
              connected: true,
              gitIdentity,
              isWorktree: Boolean(workspace.worktree || gitIdentity?.isWorktree),
            };
          }),
          ...connectedRemoteWorkspaces.map(({ host, workspace }) => ({
            id: workspace.id,
            label: workspace.label,
            workspaceRoot: workspace.remoteRoot,
            kind: 'ssh' as const,
            updatedAt: workspace.updatedAt,
            hostId: host.id,
            hostLabel: host.label,
            connected: true,
            gitIdentity:
              refreshed[workspace.id] ?? null,
          })),
        ];
        const repository = mr.http_url_to_repo
          ? normalizeWorkspaceGitRemote('origin', mr.http_url_to_repo)
          : null;
        const nextResolution = repository
          ? resolveMrWorkspace(candidates, repository, mr.source_branch)
          : { kind: 'checkout' as const };
        setResolution(nextResolution);

        if (nextResolution.kind === 'workspace') {
          const workspace = nextResolution.workspace;
          const nextInfo = checkoutInfoForWorkspace(workspace);
          if (targetHostIdRef.current === workspace.hostId) {
            setInfo(nextInfo);
          } else {
            setInfo(null);
          }
          return;
        }
        if (nextResolution.kind === 'repository') {
          return;
        }

        // Preserve discovery of checkouts created by older Desktop versions.
        // Project/MR numbers alone are not unique across GitLab instances.
        if (!mr.http_url_to_repo) return;
        type Hit = { worktreePath: string; checkoutId: string; hostId: string | null };
        let hit: Hit | null = null;

        const orderedRemoteIds = [
          ...(preferredHostId && remoteHostIds.includes(preferredHostId) ? [preferredHostId] : []),
          ...remoteHostIds.filter((id) => id !== preferredHostId),
        ];

        for (const hostId of orderedRemoteIds) {
          try {
            const remoteList = await rpc.mrCheckoutList({ hostId, cloneUrl: mr.http_url_to_repo ?? undefined });
            if (!isCurrent()) return;
            const remoteHit = remoteList.find(
              (l) => l.projectId === mr.project_id && l.mrIid === mr.iid && l.exists,
            );
            if (remoteHit) {
              hit = { worktreePath: remoteHit.worktreePath, checkoutId: remoteHit.checkoutId, hostId };
              break;
            }
          } catch {
            // Host unreachable — keep looking.
          }
        }

        if (!hit && !targetHostId) {
          const localList = await rpc.mrCheckoutList({ cloneUrl: mr.http_url_to_repo ?? undefined });
          if (!isCurrent()) return;
          const localHit = localList.find(
            (l) => l.projectId === mr.project_id && l.mrIid === mr.iid && l.exists,
          );
          if (localHit) {
            hit = { worktreePath: localHit.worktreePath, checkoutId: localHit.checkoutId, hostId: null };
          }
        }

        if (!isCurrent()) return;

        if (hit) {
          const nextInfo: CheckoutInfo = {
            worktreePath: hit.worktreePath,
            checkoutId: hit.checkoutId,
            fetchedFrom: 'mr-ref',
            hostId: hit.hostId,
            source: 'checkout',
          };
          if (targetHostIdRef.current === (hit.hostId ?? undefined)) {
            setInfo(nextInfo);
          }
        }
      } catch {
        // IPC unavailable (e.g. browser preview)
      } finally {
        if (isCurrent()) setProbing(false);
      }
    })();
    return () => { probeGenRef.current++; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- remote ids joined
  }, [
    localWorkspaces,
    mr.http_url_to_repo,
    mr.iid,
    mr.project_id,
    mr.source_branch,
    remoteHostIds.join(','),
    remoteHosts,
    targetHostId,
    tryCapture,
    enabled,
  ]);

  const start = useMutation({
    mutationFn: async () => {
      const lease = capture();
      if (!mr.http_url_to_repo) {
        throw new Error(
          'No clone URL on this MR. mr-hub needs to surface http_url_to_repo (refresh and retry).',
        );
      }
      const hostId = targetHostId;
      const token = runtimeUrl ? await fetchGitlabRawToken(runtimeUrl).catch(() => null) : null;
      if (!lease.isCurrent()) return null;
      const result = await rpc.mrCheckoutStart({
        projectId: mr.project_id,
        mrIid: mr.iid,
        cloneUrl: mr.http_url_to_repo,
        sourceBranch: mr.source_branch,
        token: token ?? undefined,
        hostId,
        owner: lease.owner,
      });
      return { result, isCurrent: lease.isCurrent };
    },
    onSuccess: (completed) => {
      if (!completed?.isCurrent()) return;
      const r = completed.result;
      const nextInfo: CheckoutInfo = {
        worktreePath: r.worktreePath,
        checkoutId: r.checkoutId,
        warnings: r.warnings,
        fetchedFrom: r.fetchedFrom,
        hostId: r.hostId,
        source: 'checkout',
      };
      setInfo(nextInfo);
    },
  });

  const createWorktree = useMutation({
    mutationFn: async () => {
      const lease = capture();
      if (resolution.kind !== 'repository') {
        throw new Error('No matching local repository is available.');
      }
      const hostId = resolution.workspace.hostId ?? null;
      const workspace = await rpc.createWorktreeWorkspace(resolution.workspace.id, {
        workspaceName: `MR !${mr.iid} · ${mr.source_branch}`,
        branchName: mr.source_branch,
        allowExistingBranch: true,
        fetchRemote: resolution.remote.name,
      }, lease.owner);
      return { workspace, hostId, isCurrent: lease.isCurrent };
    },
    onSuccess: ({ workspace, hostId, isCurrent }) => {
      if (!isCurrent()) return;
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
        queryClient.invalidateQueries({ queryKey: ['workspace-git-identities'] }),
      ]);
      const nextInfo: CheckoutInfo = {
        worktreePath: 'remoteRoot' in workspace ? workspace.remoteRoot : workspace.workspace_root,
        fetchedFrom: 'source-branch',
        hostId,
        source: 'worktree',
        workspaceId: workspace.id,
        workspaceLabel: workspace.label,
      };
      setInfo(nextInfo);
    },
  });

  const cleanup = useMutation({
    mutationFn: async () => {
      const lease = capture();
      if (!info?.checkoutId) throw new Error('Refresh the checkout location before removing it.');
      const hostId = info.hostId ?? targetHostId;
      await rpc.mrCheckoutCleanup({ checkoutId: info.checkoutId, hostId, owner: lease.owner });
      return { isCurrent: lease.isCurrent };
    },
    onSuccess: ({ isCurrent }) => {
      if (!isCurrent()) return;
      setInfo(null);
    },
  });

  const reveal = useMutation({
    mutationFn: async (path: string) => rpc.revealPath(path),
  });

  const isRemote = Boolean(targetHostId);
  const destLabel = activeSpace.name;
  const selectedMatchesResolution =
    resolution.kind !== 'checkout' && targetHostId === resolution.workspace.hostId;

  return (
    <Card
      className="shrink-0 rounded-none border-x-0 border-t-0 bg-transparent shadow-none"
      aria-labelledby="mr-checkout-heading"
    >
      <CardHeader className="gap-1 px-4 pb-2.5 pt-3.5">
        <CardTitle id="mr-checkout-heading" className="text-xs font-semibold">
          Work on this MR
        </CardTitle>
        <CardDescription className="flex min-w-0 text-xs">
          <span className="shrink-0">on&nbsp;</span>
          <span className="truncate" title={destLabel}>
            {destLabel}
          </span>
        </CardDescription>
      </CardHeader>

      <CardContent className="flex flex-col gap-2 px-4 pb-3 pt-0">
        {!info && resolution.kind === 'repository' && selectedMatchesResolution ? (
          <div className="flex min-w-0 flex-col gap-2">
            <p className="text-xs text-muted-foreground">
              Repository found in{' '}
              <span className="font-medium text-foreground">{resolution.workspace.label}</span>.
              Create a worktree for{' '}
              <span className="font-mono text-foreground">{mr.source_branch}</span>.
            </p>
            <Button
              size="sm"
              className="h-8 w-full text-xs"
              onClick={() => createWorktree.mutate()}
              disabled={!enabled || createWorktree.isPending || probing}
            >
              {createWorktree.isPending ? (
                <Loader2 data-icon="inline-start" className="animate-spin" />
              ) : null}
              Create worktree
            </Button>
            {createWorktree.isError ? (
              <Button
                size="sm"
                variant="ghost"
                className="h-8 w-full text-xs"
                onClick={() => setResolution({ kind: 'checkout' })}
              >
                Use isolated checkout instead
              </Button>
            ) : null}
          </div>
        ) : !info ? (
          <div className="flex min-w-0 flex-col gap-2">
            <Button
              size="sm"
              variant="default"
              className="h-8 w-full text-xs"
              onClick={() => start.mutate()}
              disabled={!enabled || start.isPending || probing || !mr.http_url_to_repo}
              title={
                isRemote
                  ? `Clone and add a git worktree for this MR on ${destLabel}`
                  : 'Clone and add a git worktree for this MR on this computer'
              }
            >
              {start.isPending || probing ? (
                <Loader2 data-icon="inline-start" className="animate-spin" />
              ) : null}
              {probing ? 'Checking…' : 'Checkout'}
            </Button>
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-2">
            <p
              className="w-full truncate rounded-md border bg-muted/30 px-2.5 py-2 font-mono text-xs text-muted-foreground"
              title={
                info.hostId
                  ? `${destLabel}:${info.worktreePath}`
                  : info.worktreePath
              }
            >
              {info.hostId ? `${destLabel}:` : ''}
              {info.worktreePath}
            </p>
            {!info.hostId ? (
              <Button
                size="sm"
                variant="outline"
                className="h-8 w-full text-xs"
                onClick={() => reveal.mutate(info.worktreePath)}
                title="Open checkout folder"
                aria-label="Open checkout folder"
              >
                <FolderOpen data-icon="inline-start" />
                Open checkout folder
              </Button>
            ) : null}
            {info.source === 'checkout' ? (
              <Button
                size="sm"
                variant="ghost"
                className="h-8 w-full text-xs text-destructive hover:text-destructive"
                onClick={() => cleanup.mutate()}
                disabled={!enabled || cleanup.isPending}
                title="Remove checkout"
                aria-label="Remove checkout"
              >
                {cleanup.isPending ? (
                  <Loader2 data-icon="inline-start" className="animate-spin" />
                ) : (
                  <Trash2 data-icon="inline-start" />
                )}
                Remove checkout
              </Button>
            ) : null}
          </div>
        )}

        {info?.warnings?.length ? (
          <Alert className="py-2"><AlertCircle /><AlertDescription>{info.warnings.join(' ')}</AlertDescription></Alert>
        ) : null}
        {start.isError ? (
          <Alert variant="destructive" className="py-2">
            <AlertCircle />
            <AlertDescription>
              {start.error instanceof Error ? start.error.message : String(start.error)}
            </AlertDescription>
          </Alert>
        ) : null}

        {createWorktree.isError ? (
          <Alert variant="destructive" className="py-2">
            <AlertCircle />
            <AlertDescription>
              {createWorktree.error instanceof Error
                ? createWorktree.error.message
                : String(createWorktree.error)}
            </AlertDescription>
          </Alert>
        ) : null}

        {info?.source === 'workspace' ? (
          <p className="text-xs text-muted-foreground">
            Using the existing workspace
            {info.workspaceLabel ? ` “${info.workspaceLabel}”` : ''}.
          </p>
        ) : info?.source === 'worktree' ? (
          <p className="text-xs text-muted-foreground">
            Worktree created from the existing repository.
          </p>
        ) : info?.fetchedFrom === 'source-branch' ? (
          <p className="text-xs text-muted-foreground">
            MR ref unavailable; checked out the source branch instead.
          </p>
        ) : !info && !mr.http_url_to_repo ? (
          <Alert className="py-2">
            <AlertCircle />
            <AlertDescription>
              MR has no clone URL yet — refresh the MR detail to pick up http_url_to_repo.
            </AlertDescription>
          </Alert>
        ) : !info && probing ? (
          <p className="text-xs text-muted-foreground">Checking for an existing checkout…</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
