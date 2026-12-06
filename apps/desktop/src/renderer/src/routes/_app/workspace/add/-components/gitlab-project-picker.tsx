import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { GitForkIcon, SearchIcon } from 'lucide-react';

import type { SpaceSummary } from '@shared/space-types';
import { RuntimeRepositoriesClient } from 'cairnly-runtime-bindings/git';
import {
  fetchGitlabProjects,
  fetchGitlabRawToken,
  type GitlabProject,
} from '@/features/mr-hub/api';
import { messageFromElectronError } from '@/lib/localize-electron-error';
import { queryKeys } from '@/lib/query-keys';
import { getElectronAPI } from '@/lib/rpc';
import { Avatar, AvatarFallback } from '@/ui/avatar';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/ui/card';
import { EmptyState, InlineError } from '@/ui/empty-state';
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from '@/ui/form-field';
import { Input } from '@/ui/input';
import { ScrollArea } from '@/ui/scroll-area';
import { Skeleton } from '@/ui/skeleton';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { useSpaceNavigation } from '@/features/spaces/SpaceNavigationProvider';
import { useSpaceGitlabImportView } from '@/features/spaces/use-space-page-view';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import { Alert, AlertDescription } from '@/ui/alert';
import {
  gitlabProjectInitial,
  indexClonedGitlabProjects,
  proposedClonePath,
} from './gitlab-project-state';

type GitlabProjectPickerProps = {
  runtimeUrl: string | null;
  gitlabUrl: string;
  canImport: boolean;
  onRefreshConnection: () => Promise<unknown>;
  /** The clone finished and Runtime registered the project; open it. */
  onImported: (workspaceId: string) => void;
};

const DEFAULT_CLONE_ROOT = '~/Projects';

function searchableProjectText(project: GitlabProject): string {
  return [project.name, project.path_with_namespace, project.description]
    .filter((value): value is string => typeof value === 'string')
    .join('\n')
    .toLocaleLowerCase('en-US');
}

export function GitlabProjectPicker(props: GitlabProjectPickerProps) {
  const { activeSpace } = useActiveSpace();
  const accountId = useUser()?.id;
  const target = useMemo(() => ({ active: false, key: JSON.stringify([accountId, activeSpace.id, activeSpace.generation, props.runtimeUrl, props.gitlabUrl, activeSpace.connected]) }),
    [accountId, activeSpace.id, activeSpace.generation, props.runtimeUrl, props.gitlabUrl, activeSpace.connected]);
  const current = useRef(target);
  current.current = target;
  useEffect(() => { target.active = true; return () => { target.active = false; }; }, [target]);
  if (!accountId) return null;
  return <SpaceGitlabProjectPicker key={target.key} {...props} accountId={accountId} space={activeSpace}
    isCurrent={() => target.active && current.current === target} />;
}

function SpaceGitlabProjectPicker({ runtimeUrl, gitlabUrl, canImport, onRefreshConnection, onImported, accountId, space, isCurrent }: GitlabProjectPickerProps & {
  accountId: string; space: SpaceSummary; isCurrent: () => boolean;
}) {
  const { t } = useTranslation('workspace');
  const { t: te } = useTranslation('errors');
  const queryClient = useQueryClient();
  const { captureSelection } = useSpaceNavigation();
  const [{ search, cloneRoot }, updateView] = useSpaceGitlabImportView(space);
  const connected = Boolean(runtimeUrl && space.connected && space.runtimeUrl === runtimeUrl);

  const projectOptions = spaceCachedQueryOptions({
    queryClient, scope: { accountId, spaceId: space.id, resource: ['gitlab-projects', gitlabUrl] },
    generation: space.generation, enabled: connected && canImport,
    queryKey: ['mr-hub', 'gitlab-projects', runtimeUrl],
    queryFn: () => fetchGitlabProjects(runtimeUrl!),
  });
  const projectsQuery = useSpaceCachedQuery({
    ...projectOptions,
    staleTime: 60_000,
    retry: false,
  });
  const data = projectsQuery.presentationData;
  const projects = useMemo(() => {
    const term = search.trim().toLocaleLowerCase('en-US');
    const items = data?.items ?? [];
    return term
      ? items.filter((project) => searchableProjectText(project).includes(term))
      : items;
  }, [data?.items, search]);

  const repositoryOptions = spaceCachedQueryOptions({
    queryClient, scope: { accountId, spaceId: space.id, resource: ['git-repositories'] },
    generation: space.generation, enabled: connected,
    queryKey: ['git-repositories', runtimeUrl],
    queryFn: () => new RuntimeRepositoriesClient(runtimeUrl!).catalog(),
  });
  const repositoriesQuery = useSpaceCachedQuery({
    ...repositoryOptions,
    staleTime: 30_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const clonedProjects = useMemo(
    () => indexClonedGitlabProjects(
      (repositoriesQuery.presentationData?.workspaces ?? []).map((workspace) => ({
        workspaceId: workspace.workspaceId,
        workspaceRoot: workspace.workspaceRoot,
        gitIdentity: workspace.error ? null : workspace.identity,
      })),
      gitlabUrl,
    ),
    [gitlabUrl, repositoriesQuery.presentationData],
  );
  const hasValidTarget = connected && canImport && (space.kind === 'local' || Boolean(space.hostId))
    && projectsQuery.isSuccess && !projectsQuery.isPlaceholderData
    && repositoriesQuery.isSuccess && !repositoriesQuery.isPlaceholderData;
  const hasValidCloneRoot = Boolean(cloneRoot.trim());
  const currentCapability = useRef(hasValidTarget);
  useLayoutEffect(() => {
    currentCapability.current = hasValidTarget;
  });
  const mutationKey = ['gitlab-project-import', accountId, space.id];
  const isImportingAny = useIsMutating({ mutationKey, exact: true }) > 0;
  const importProject = useMutation({
    mutationKey,
    mutationFn: async ({ project, selectionIsCurrent }: { project: GitlabProject; selectionIsCurrent: () => boolean }) => {
      if (!isCurrent() || !selectionIsCurrent() || !currentCapability.current) throw new Error(t('gitlab_target_changed'));
      if (!hasValidTarget) throw new Error(t('choose_space'));
      if (!hasValidCloneRoot) throw new Error(t('clone_location_required'));
      if (!project.http_url_to_repo)
        throw new Error(t('gitlab_clone_url_unavailable'));
      const token = await fetchGitlabRawToken(runtimeUrl!);
      if (!isCurrent() || !selectionIsCurrent() || !currentCapability.current) throw new Error(t('gitlab_target_changed'));
      if (!token) throw new Error(t('gitlab_token_unavailable'));
      return getElectronAPI().gitlabProjectImport({
        owner: { accountId, runtimeUrl: runtimeUrl!, generation: space.generation },
        target:
          space.kind === 'local'
            ? { kind: 'local' }
            : { kind: 'ssh', hostId: space.hostId! },
        configuredGitlabUrl: gitlabUrl,
        cloneUrl: project.http_url_to_repo,
        cloneRoot: cloneRoot.trim(),
        projectPath: project.path_with_namespace,
        projectName: project.name,
        token,
      });
    },
    onSuccess: (workspace, { selectionIsCurrent }) => {
      // Refresh navigation/catalogue data in the background; it is not a
      // prerequisite for opening the project Runtime has already registered.
      void Promise.all([
        queryClient.invalidateQueries({ predicate: query => query.meta?.spaceCache === repositoryOptions.meta?.spaceCache }),
        queryClient.invalidateQueries({ queryKey: ['workspace-git-identities'] }),
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.remoteWorkspaces(),
        }),
        queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
      ]);
      if (!isCurrent() || !selectionIsCurrent()) return;
      onImported(workspace.workspaceId);
    },
  });
  const refreshing = projectsQuery.isFetching || repositoriesQuery.isFetching;
  const cacheMessage = !connected ? t(data ? 'gitlab_cache_saved' : 'gitlab_connect_to_load', { name: space.name })
    : projectsQuery.isError || repositoriesQuery.isError ? t('gitlab_cache_failed', { name: space.name })
      : !canImport || projectsQuery.isCachedData || repositoriesQuery.isCachedData ? t('gitlab_cache_refreshing', { name: space.name }) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      {cacheMessage && <Alert role="status"><AlertDescription className="flex flex-wrap items-center justify-between gap-3">
        <span>{cacheMessage}</span>
        {connected && <Button variant="outline" size="sm" disabled={refreshing} onClick={() => {
          if (isCurrent() && !refreshing) void Promise.all([onRefreshConnection(), projectsQuery.refetch(), repositoriesQuery.refetch()]);
        }}>{t('common:retry')}</Button>}
      </AlertDescription></Alert>}
      <FieldGroup className="grid gap-3 md:grid-cols-2">
        <Field data-invalid={!hasValidCloneRoot}>
          <FieldLabel htmlFor="gitlab-project-clone-location">
            {t('clone_location')}
          </FieldLabel>
          <Input
            id="gitlab-project-clone-location"
            value={cloneRoot}
            onChange={(event) =>
              updateView(view => ({ ...view, cloneRoot: event.target.value }))
            }
            placeholder={DEFAULT_CLONE_ROOT}
            aria-invalid={!hasValidCloneRoot}
            disabled={isImportingAny}
          />
          <FieldDescription>{t('gitlab_clone_location_desc')}</FieldDescription>
        </Field>

        <Field>
          <FieldLabel htmlFor="gitlab-project-search">
            {t('search_repositories')}
          </FieldLabel>
          <div className="relative">
            <SearchIcon
              className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden
            />
            <Input
              id="gitlab-project-search"
              className="pl-9"
              value={search}
              onChange={(event) => updateView(view => ({ ...view, search: event.target.value }))}
              placeholder={t('search_repositories_placeholder')}
            />
          </div>
          <FieldDescription>
            {data
              ? t('gitlab_repository_count', {
                  count: data.count,
                })
              : t('loading_repositories')}
          </FieldDescription>
        </Field>
      </FieldGroup>

      {isImportingAny && <p role="status" className="text-sm text-muted-foreground">
        {t('gitlab_import_in_progress', { name: space.name })}
      </p>}
      {importProject.isError ? (
        <InlineError
          message={messageFromElectronError(
            importProject.error,
            t('failed_import_repository'),
            te,
          )}
        />
      ) : null}

      {projectsQuery.isLoading && !data ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
          {Array.from({ length: 8 }, (_, index) => (
            <Skeleton key={index} className="h-40" />
          ))}
        </div>
      ) : !data ? null : projects.length === 0 ? (
        <EmptyState
          icon={GitForkIcon}
          title={
            search ? t('no_matching_repositories') : t('no_gitlab_repositories')
          }
          description={
            search
              ? t('try_another_repository_search')
              : t('no_gitlab_repositories_desc')
          }
        />
      ) : (
        <ScrollArea className="min-h-0 flex-1 pr-3">
          <div className="grid gap-3 pb-1 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
            {projects.map((project) => {
              const isImporting =
                importProject.isPending &&
                importProject.variables?.project.id === project.id;
              const clonedWorkspace = clonedProjects.get(
                project.path_with_namespace,
              );
              return (
                <Card
                  key={project.id}
                  className="flex min-h-40 flex-col shadow-none"
                >
                  <CardHeader className="p-4 pb-2">
                    <div className="flex items-start gap-3">
                      <Avatar className="size-9 rounded-md">
                        <AvatarFallback className="rounded-md text-sm font-semibold text-muted-foreground">
                          {gitlabProjectInitial(project.name)}
                        </AvatarFallback>
                      </Avatar>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <CardTitle
                            className="min-w-0 flex-1 truncate text-sm"
                            title={project.name}
                          >
                            {project.name}
                          </CardTitle>
                          {clonedWorkspace ? (
                            <Badge variant="secondary" className="shrink-0">
                              {t('cloned')}
                            </Badge>
                          ) : null}
                        </div>
                        <CardDescription
                          className="mt-1 truncate text-xs"
                          title={project.path_with_namespace}
                        >
                          {project.path_with_namespace}
                        </CardDescription>
                      </div>
                    </div>
                  </CardHeader>
                  <CardContent className="flex-1 px-4 pb-3 pt-0">
                    <p className="line-clamp-2 text-xs leading-5 text-muted-foreground">
                      {project.description || t('no_repository_description')}
                    </p>
                    <p className="mt-2 truncate font-mono text-xs text-muted-foreground">
                      {clonedWorkspace?.workspaceRoot ??
                        proposedClonePath(
                          cloneRoot,
                          project.path_with_namespace,
                        )}
                    </p>
                  </CardContent>
                  <CardFooter className="px-4 pb-4 pt-0">
                    <Button
                      variant="outline"
                      size="sm"
                      className="w-full"
                      disabled={
                        isImportingAny ||
                        !hasValidTarget ||
                        !hasValidCloneRoot ||
                        Boolean(clonedWorkspace)
                      }
                      onClick={() => {
                        if (isCurrent() && hasValidTarget && queryClient.isMutating({ mutationKey, exact: true }) === 0) {
                          importProject.mutate({ project, selectionIsCurrent: captureSelection() });
                        }
                      }}
                    >
                      {clonedWorkspace
                        ? t('cloned')
                        : isImporting
                          ? t('adding_repository')
                          : t('add_from_gitlab')}
                    </Button>
                  </CardFooter>
                </Card>
              );
            })}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}
