import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { useQueryClient } from '@tanstack/react-query';
import GitlabBrand from '@thesvg/react/gitlab';
import {
  ArrowRightIcon,
  BookOpenIcon,
  FileTextIcon,
  FolderPlusIcon,
  GlobeIcon,
  LayoutTemplateIcon,
  LightbulbIcon,
  MonitorIcon,
  PenLineIcon,
  RefreshCwIcon,
} from 'lucide-react';
import { Button } from '@/ui/button';
import { Alert, AlertDescription } from '@/ui/alert';
import { Card } from '@/ui/card';
import { messageFromElectronError } from '@/lib/localize-electron-error';
import { cn } from '@/lib/utils';
import { getElectronAPI } from '@/lib/rpc';
import { queryKeys } from '@/lib/query-keys';
import type { ExplorationWorkspaceCategory } from '@shared/workspace-types';
import {
  useUser,
} from '@/providers/host-state-provider';
import { spaceCachedQueryOptions } from '@/lib/space-query-cache';
import { useSpaceCachedQuery } from '@/lib/use-space-cached-query';
import { useActiveSpace } from '@/providers/space-provider';
import { useSpaceActionOwner } from '@/features/spaces/use-space-action-owner';
import { useWorkspaceTemplates } from '@/features/workspace/hooks/use-workspace-templates';
import { fetchGitlabStatus } from '@/features/mr-hub/api';
import { GitlabProjectPicker } from '@/routes/_app/workspace/add/-components/gitlab-project-picker';
import { settle } from '@/lib/settle';

export type WorkspaceAddStep = 'workspace' | 'exploration' | 'gitlab';

/** Starter packs make folders on this machine, so a remote Space never shows them. */
export function useEffectiveAddStep(requested: WorkspaceAddStep): WorkspaceAddStep {
  const { activeSpace } = useActiveSpace();
  return requested === 'exploration' && activeSpace.kind !== 'local' ? 'workspace' : requested;
}

/** Each step's words: the page puts them in its body, the dialog in its header. */
export function useAddProjectStepCopy(step: WorkspaceAddStep): {
  title: string;
  heading: string;
  description: string;
} {
  const { t } = useTranslation('workspace');
  const { activeSpace } = useActiveSpace();
  if (step === 'exploration') {
    return {
      title: t('exploration_type'),
      heading: t('choose_exploration_starter'),
      description: t('exploration_starter_desc'),
    };
  }
  if (step === 'gitlab') {
    return {
      title: t('gitlab_projects'),
      heading: t('choose_gitlab_repository'),
      description: t('choose_gitlab_repository_desc', { name: activeSpace.name }),
    };
  }
  return {
    title: t('add_workspace'),
    heading: t('create_or_connect_workspace'),
    description: t('add_workspace_desc'),
  };
}

type AddProjectStepsProps = {
  step: WorkspaceAddStep;
  onStepChange: (step: WorkspaceAddStep) => void;
  onOpenLocal: () => void;
  onOpenRemote: (spaceId: string) => void;
  /** A starter pack or a GitLab clone made its project; open it. */
  onCreated: (workspaceId: string) => void;
};

/**
 * The ways to add a project, and the two that complete inside this view:
 * starter packs and the GitLab picker. The Add project dialog and the
 * /workspace/add page both host it.
 */
export function AddProjectSteps({
  step,
  onStepChange,
  onOpenLocal,
  onOpenRemote,
  onCreated,
}: AddProjectStepsProps) {
  const { t } = useTranslation('workspace');
  const { t: te } = useTranslation('errors');
  const queryClient = useQueryClient();
  const { activeSpace, runtimeUrl } = useActiveSpace();
  const accountId = useUser()?.id;
  const [creatingExploration, setCreatingExploration] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setError(null);
  }, [activeSpace.id, step]);
  const connected = Boolean(runtimeUrl && activeSpace.connected);
  const explorationOwner = useSpaceActionOwner(['starter-pack'], activeSpace.kind === 'local');
  useEffect(() => {
    setCreatingExploration(false);
    setError(null);
  }, [explorationOwner.key, explorationOwner.enabled]);
  const gitlabStatusQuery = useSpaceCachedQuery({
    ...spaceCachedQueryOptions({
      queryClient,
      scope: accountId ? { accountId, spaceId: activeSpace.id, resource: ['gitlab-status'] } : null,
      generation: activeSpace.generation,
      queryKey: ['mr-hub', 'gitlab-status', runtimeUrl],
      queryFn: () => fetchGitlabStatus(runtimeUrl!),
      enabled: connected,
    }),
    staleTime: 30_000,
    retry: false,
  });
  const gitlabStatus = gitlabStatusQuery.presentationData;
  const gitlabImportAvailable = Boolean(
    gitlabStatus?.connected && gitlabStatus.gitlab_url,
  );
  const templatesQuery = useWorkspaceTemplates(step === 'exploration');
  const cachedTemplates = templatesQuery.templates;

  const createExplorationWorkspace = async (category: ExplorationWorkspaceCategory) => {
    if (!templatesQuery.canUseTemplates) return;
    const lease = explorationOwner.tryCapture();
    if (!lease) return;
    setError(null);
    setCreatingExploration(true);
    const created = await settle(async () => {
      const result = await getElectronAPI().ensureDefaultWorkspace({ category, owner: lease.owner });
      if (!lease.isCurrent()) return;
      if (result.unavailableSkills?.length) {
        toast.warning(
          t(result.unavailableSkills.length === 1 ? 'template_skills_unavailable' : 'template_skills_unavailable_plural', {
            count: result.unavailableSkills.length,
            names: result.unavailableSkills.join(', '),
          }),
        );
      }
      if (result.upgradeRequiredSkills?.length) {
        toast.warning(t('template_skills_upgrade_required', { names: result.upgradeRequiredSkills.join(', ') }));
      }
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() });
      if (!lease.isCurrent()) return;
      onCreated(result.workspaceId);
    });
    if (!created.ok && lease.isCurrent()) {
      setError(messageFromElectronError(created.error, te('failed_create_workspace'), te));
      setCreatingExploration(false);
    }
  };

  return (
    <>
      {error && <p className="text-sm text-destructive">{error}</p>}

      {step === 'workspace' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {activeSpace.kind === 'local' ? <>
          <WorkspaceActionCard
            icon={<FolderPlusIcon className="h-5 w-5" />}
            title={t('exploration')}
            description={t('exploration_desc')}
            action={t('choose_starter_pack')}
            onClick={() => onStepChange('exploration')}
          />
          <WorkspaceActionCard
            icon={<MonitorIcon className="h-5 w-5" />}
            title={t('local')}
            description={t('local_desc')}
            action={t('browse_folders')}
            onClick={onOpenLocal}
          />
          </> : (
            <WorkspaceActionCard
              icon={<GlobeIcon className="h-5 w-5" />}
              title={activeSpace.name}
              description={t('remote_desc')}
              action={t('browse_folders')}
              onClick={() => onOpenRemote(activeSpace.id)}
            />
          )}
          {gitlabImportAvailable ? (
            <WorkspaceActionCard
              icon={<GitlabBrand className="size-5" />}
              title={t('gitlab')}
              description={t('gitlab_desc')}
              action={t('browse_repositories')}
              onClick={() => onStepChange('gitlab')}
            />
          ) : null}
        </div>
      ) : step === 'exploration' ? (
        <div className="flex flex-col gap-2">
          <div className="flex justify-end">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              title={t('refresh')}
              aria-label={t('refresh')}
              disabled={!templatesQuery.canRefresh}
              onClick={() => void templatesQuery.refresh()}
            >
              <RefreshCwIcon size="1em" aria-hidden className={cn(templatesQuery.isFetching && 'animate-spin motion-reduce:animate-none')} />
            </Button>
          </div>
          {templatesQuery.noticeKey && <Alert role="status"><AlertDescription>
            {t(templatesQuery.noticeKey, { name: activeSpace.name })}
          </AlertDescription></Alert>}
          {templatesQuery.isLoading && !templatesQuery.presentationData ? (
            <p className="text-sm text-muted-foreground">{t('loading_starter_packs')}</p>
          ) : cachedTemplates.length === 0 ? (
            !templatesQuery.noticeKey && <p className="text-sm text-muted-foreground">{t('starter_packs_unavailable')}</p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {cachedTemplates.map((template) => {
                const { category } = template;
                return (
                  <WorkspaceActionCard
                    key={category}
                    icon={explorationCategoryIcon(category)}
                    title={explorationCategoryLabel(category, template.display_name, t)}
                    description={explorationCategoryDescription(
                      category,
                      template.description,
                      t,
                    )}
                    action={creatingExploration ? t('creating_workspace') : t('create_workspace')}
                    disabled={creatingExploration || !explorationOwner.enabled || !templatesQuery.canUseTemplates}
                    onClick={() => void createExplorationWorkspace(category)}
                  />
                );
              })}
            </div>
          )}
        </div>
      ) : gitlabImportAvailable && gitlabStatus?.gitlab_url ? (
        <GitlabProjectPicker
          runtimeUrl={runtimeUrl}
          gitlabUrl={gitlabStatus.gitlab_url}
          canImport={connected && gitlabStatusQuery.isSuccess && !gitlabStatusQuery.isPlaceholderData}
          onRefreshConnection={() => gitlabStatusQuery.refetch()}
          onImported={onCreated}
        />
      ) : connected && gitlabStatusQuery.isLoading ? (
        <p className="text-sm text-muted-foreground">{t('common:loading')}</p>
      ) : (
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">{t(!connected ? 'gitlab_connect_to_load' : 'gitlab_import_unavailable', { name: activeSpace.name })}</p>
          {connected && gitlabStatusQuery.isError && <Button variant="outline" size="sm" disabled={gitlabStatusQuery.isFetching} onClick={() => void gitlabStatusQuery.refetch()}>{t('common:retry')}</Button>}
        </div>
      )}
    </>
  );
}

function explorationCategoryLabel(
  category: ExplorationWorkspaceCategory,
  marketplaceLabel: string,
  t: (key: string) => string,
): string {
  switch (category) {
    case 'general':
      return t('exploration_general');
    case 'academic-research':
      return t('exploration_academic_research');
    case 'presentation':
      return t('exploration_presentation');
    case 'writing':
      return t('exploration_writing');
    default:
      return marketplaceLabel;
  }
}

function explorationCategoryDescription(
  category: ExplorationWorkspaceCategory,
  marketplaceDescription: string,
  t: (key: string) => string,
): string {
  switch (category) {
    case 'general':
      return t('exploration_general_desc');
    case 'academic-research':
      return t('exploration_academic_research_desc');
    case 'presentation':
      return t('exploration_presentation_desc');
    case 'writing':
      return t('exploration_writing_desc');
    default:
      return marketplaceDescription;
  }
}

function explorationCategoryIcon(category: ExplorationWorkspaceCategory): ReactNode {
  switch (category) {
    case 'general':
      return <LightbulbIcon className="h-5 w-5" />;
    case 'academic-research':
      return <BookOpenIcon className="h-5 w-5" />;
    case 'presentation':
      return <FileTextIcon className="h-5 w-5" />;
    case 'writing':
      return <PenLineIcon className="h-5 w-5" />;
    default:
      return <LayoutTemplateIcon className="h-5 w-5" />;
  }
}

function WorkspaceActionCard({
  icon,
  title,
  description,
  action,
  disabled = false,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action: string;
  disabled?: boolean;
  onClick?: () => void;
}) {
  return (
    <Card
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled}
      className={cn(
        'flex min-h-[108px] flex-col justify-center p-3.5 outline-hidden transition-colors focus-visible:ring-2 focus-visible:ring-ring',
        disabled
          ? 'cursor-not-allowed opacity-55'
          : 'cursor-pointer hover:border-primary/45 hover:bg-hover',
      )}
      onClick={disabled ? undefined : onClick}
      onKeyDown={disabled ? undefined : (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onClick?.();
      }}
    >
      <div className="flex items-start gap-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-accent/65 text-muted-foreground">
          {icon}
        </div>
        <div className="min-w-0">
          <h2 className="text-sm font-medium leading-5">{title}</h2>
          <p className="mt-0.5 text-xs leading-4 text-muted-foreground">{description}</p>
          <div className="mt-2 flex items-center gap-1.5 text-xs font-medium text-primary">
            <span>{action}</span>
            {!disabled && <ArrowRightIcon className="h-3.5 w-3.5" />}
          </div>
        </div>
      </div>
    </Card>
  );
}
