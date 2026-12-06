/**
 * A shared artifact opened inside Desktop: something from the public gallery,
 * or any share link the user was given. The share itself is read-only (the
 * owner's chat stays theirs), but the user can make a copy of their own, or
 * fork and edit it: a copy changed in a new chat into something of theirs. A
 * public artifact can also be liked or disliked here, by anyone but its owner.
 */

import { useTranslation } from 'react-i18next';
import { useNavigate } from '@tanstack/react-router';
import { inlineArtifactAssets } from 'cairnly-runtime-bindings/artifact';
import {
  CopyIcon,
  ExternalLinkIcon,
  GitForkIcon,
  LayersIcon,
  LoaderCircleIcon,
} from 'lucide-react';

import { getElectronAPI } from '@/lib/rpc';
import { MarkdownResponse } from '@/features/chat/components/message-bubble/markdown-response';
import { shareArtifactErrorKey } from '@/features/share/share-error';
import { EmptyState } from '@/ui/empty-state';
import { IconButton, ToolbarButton } from '@/ui/icon-button';
import { PageHeader } from '@/ui/page-header';
import { ARTIFACT_KIND_LABEL_KEYS } from '../artifact-icons';
import { artifactFileType, artifactLook } from '../artifact-kinds';
import { useSharedArtifact } from '../artifact-queries';
import { ArtifactBuildingState, ArtifactStage, renderErrorText } from '../artifact-view-states';
import { ArtifactReactions } from '../ArtifactReactions';
import { useArtifactChatsAvailable } from '../artifact-availability';
import { startArtifactChat } from '../open-artifact-in-chat';
import { useCopySharedArtifact } from '../use-copy-artifact';
import { useVoteOnSharedArtifact } from '../use-vote-artifact';

export function SharedArtifactPage({ shareId }: { shareId: string }) {
  const { t } = useTranslation('chat');
  const navigate = useNavigate();
  const shared = useSharedArtifact(shareId);
  const artifact = shared.data;
  const copies = useCopySharedArtifact();
  const votes = useVoteOnSharedArtifact();
  const artifactChats = useArtifactChatsAvailable();
  const fork = (prompt?: string) => startArtifactChat(navigate, { mode: 'remix', shareId }, prompt);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <PageHeader
        title={artifact?.title ?? t('artifacts_page_title')}
        description={
          artifact
            ? [
                t(ARTIFACT_KIND_LABEL_KEYS[artifactLook(artifact.kind, artifact.report)]),
                artifact.owner_name ? t('artifact_shared_by', { name: artifact.owner_name }) : null,
              ]
                .filter(Boolean)
                .join(' · ')
            : undefined
        }
        onBack={() => void navigate({ to: '/artifacts' })}
        action={
          artifact ? (
            <>
              {artifact.visibility === 'public' && (
                <ArtifactReactions
                  likes={artifact.likes}
                  dislikes={artifact.dislikes}
                  forks={artifact.forks}
                  myVote={artifact.my_vote}
                  canVote={!artifact.is_owner && votes.voting !== shareId}
                  onVote={(value) => votes.vote(shareId, value, artifact.my_vote)}
                  className="mr-1"
                />
              )}
              <IconButton
                icon={ExternalLinkIcon}
                label={t('artifact_open_on_web')}
                tooltip={t('artifact_open_on_web')}
                onClick={() => void getElectronAPI().openExternalUrl(artifact.url)}
              />
              <ToolbarButton
                variant="ghost"
                disabled={copies.copying === artifact.share_id}
                onClick={() => void copies.copy(artifact.share_id)}
              >
                {copies.copying === artifact.share_id ? <LoaderCircleIcon size="1em" className="animate-spin" /> : <CopyIcon size="1em" />}
                {t('artifact_make_copy')}
              </ToolbarButton>
              {artifactChats && (
                <ToolbarButton onClick={() => fork()}>
                  <GitForkIcon size="1em" />
                  {t('artifact_fork_and_edit')}
                </ToolbarButton>
              )}
            </>
          ) : undefined
        }
      />
      <div className="relative flex min-h-0 flex-1 flex-col">
        {shared.isLoading ? (
          <ArtifactBuildingState kind="document" building={false} />
        ) : shared.isError || !artifact ? (
          <EmptyState icon={LayersIcon} title={t(shareArtifactErrorKey(shared.error))} />
        ) : artifactFileType(artifact.kind).language !== null ? (
          <ArtifactStage
            kind={artifact.kind}
            content={artifact.content}
            title={artifact.title}
            version={`${artifact.share_id}:${artifact.version}`}
            assets={artifact.assets}
            // Someone else's artifact is fixed in a fork of it.
            onFix={artifactChats ? (error) => fork(t('artifact_fix_request', { error: renderErrorText(error) })) : undefined}
          />
        ) : (
          <div className="h-full overflow-y-auto">
            <article className="mx-auto max-w-3xl px-6 pb-16 pt-6 text-sm leading-relaxed">
              <MarkdownResponse dataImages>{inlineArtifactAssets(artifact.content, artifact.assets)}</MarkdownResponse>
            </article>
          </div>
        )}
      </div>
    </div>
  );
}
