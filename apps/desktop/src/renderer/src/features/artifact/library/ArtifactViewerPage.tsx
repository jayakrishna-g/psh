/**
 * One of the user's artifacts, full page, under one bar: the artifact's own
 * tools (source, copy, download, share), back to the chat working on it,
 * "Fork and edit" (a copy to change in a new chat, the original untouched),
 * and delete. A copy of a shared artifact or a fork says where it came from.
 */

import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from '@tanstack/react-router';
import {
  GitForkIcon,
  LayersIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
  Trash2Icon,
} from 'lucide-react';
import type { ArtifactSummary } from 'cairnly-runtime-bindings/types';

import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import { useRuntimeUrl } from '@/providers/host-state-provider';
import { EmptyState } from '@/ui/empty-state';
import { IconButton, ToolbarButton } from '@/ui/icon-button';
import { PageHeader } from '@/ui/page-header';
import { Separator } from '@/ui/separator';
import { useArtifactChatsAvailable } from '../artifact-availability';
import { ARTIFACT_KIND_LABEL_KEYS } from '../artifact-icons';
import { artifactLook } from '../artifact-kinds';
import { useArtifactLibrary } from '../artifact-queries';
import { ArtifactView } from '../artifacts-panel';
import { openArtifactInChat, startArtifactChat } from '../open-artifact-in-chat';
import { useDeleteArtifact } from '../use-delete-artifact';

/** Where a copy came from: "Copy of “AI Day” by Ada", or null for an original. */
export function useCopiedFrom(summary: Pick<ArtifactSummary, 'source'> | undefined): string | null {
  const { t } = useTranslation('chat');
  const source = summary?.source;
  if (!source) return null;
  return source.owner_name
    ? t('artifact_copied_from_owner', { title: source.title, name: source.owner_name })
    : t('artifact_copy_of', { title: source.title });
}

export function ArtifactViewerPage({ artifactId }: { artifactId: string }) {
  const { t } = useTranslation('chat');
  const navigate = useNavigate();
  const runtimeUrl = useRuntimeUrl();
  const artifacts = useArtifactLibrary();
  const workspaces = useWorkspaces();
  const deletion = useDeleteArtifact(runtimeUrl);
  const artifactChats = useArtifactChatsAvailable();
  const summary = artifacts.data?.find((artifact) => artifact.artifact_id === artifactId);
  // The chat can only be opened while its workspace is still listed.
  const workspaceListed = workspaces.data?.some((workspace) => workspace.id === summary?.workspace_id) ?? false;
  const chat =
    summary?.workspace_id && summary.chat_id && workspaceListed
      ? { workspaceId: summary.workspace_id, chatId: summary.chat_id, artifactId }
      : null;
  const back = () => void navigate({ to: '/artifacts' });
  const copiedFrom = useCopiedFrom(summary);

  const header = (tools?: ReactNode) => (
    <PageHeader
      title={summary?.title ?? t('artifacts_page_title')}
      description={
        summary
          ? [t(ARTIFACT_KIND_LABEL_KEYS[artifactLook(summary.kind, summary.report)]), copiedFrom].filter(Boolean).join(' · ')
          : undefined
      }
      onBack={back}
      action={
        summary ? (
          <>
            {tools}
            {tools && <Separator orientation="vertical" className="mx-1 h-4" />}
            {chat && (
              <ToolbarButton variant="ghost" onClick={() => openArtifactInChat(navigate, chat)}>
                <MessageSquareIcon size="1em" />
                {t('artifact_open_in_chat')}
              </ToolbarButton>
            )}
            {summary.exists && artifactChats && (
              <ToolbarButton onClick={() => startArtifactChat(navigate, { mode: 'fork', artifactId })}>
                <GitForkIcon size="1em" />
                {t('artifact_fork_and_edit')}
              </ToolbarButton>
            )}
            <IconButton
              icon={Trash2Icon}
              label={t('artifact_delete')}
              tooltip={t('artifact_delete')}
              className="text-muted-foreground hover:text-destructive"
              onClick={async () => {
                const deleted = await deletion.remove({
                  artifactId,
                  title: summary.title,
                  shared: summary.share != null,
                });
                if (deleted) back();
              }}
            />
          </>
        ) : undefined
      }
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {summary ? (
        <ArtifactView key={artifactId} runtimeUrl={runtimeUrl} summary={summary} layout="page" renderHeader={header} />
      ) : (
        <>
          {header()}
          <div className="min-h-0 flex-1">
            {artifacts.isLoading ? (
              <p className="flex items-center gap-1.5 p-6 text-xs text-muted-foreground">
                <LoaderCircleIcon className="size-3.5 animate-spin" />
                {t('artifacts_loading')}
              </p>
            ) : (
              <EmptyState icon={LayersIcon} title={t('artifact_not_found')} description={t('artifact_not_found_hint')} />
            )}
          </div>
        </>
      )}
      {deletion.dialog}
    </div>
  );
}
