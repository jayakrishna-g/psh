/**
 * Cards for the artifacts an assistant message created or edited, shown once
 * the message has finished streaming.
 *
 * They sit below the message rather than beside the tool call, so they stay
 * visible when the work folds into its "Worked for …" summary or a tool group.
 * Clicking one opens the Artifacts panel on it. While the message streams,
 * each artifact write or file edit refreshes the panel's data, a newly
 * created artifact opens the panel, and the artifacts it touches count as
 * being built (`artifact-in-progress.ts`); history loaded later does none of it.
 *
 * Created artifacts come straight from `create_artifact`'s output; edited ones
 * are files in the artifacts folder, matched to the user's artifacts by path
 * (an edited file nobody registered gets no card).
 */

import { memo, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronRightIcon } from 'lucide-react';
import type { ArtifactKind } from 'cairnly-runtime-bindings/types';

import { openArtifactInPane } from '@/chat-dock/dock-actions';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { ArtifactKindTile } from './ArtifactKindIcon';
import { ARTIFACT_KIND_LABEL_KEYS } from './artifact-icons';
import { artifactLook } from './artifact-kinds';
import { invalidateArtifactLists, useArtifacts } from './artifact-queries';
import { publishArtifactsInProgress } from './artifact-in-progress';
import { artifactActivity, artifactFilePath, type ArtifactActivity } from './artifact-tool-output';

type ArtifactCardsProps = {
  timeline: Parameters<typeof artifactActivity>[0];
  workspaceId: string;
  chatId?: string;
  paneId?: string;
  isStreaming: boolean;
};

type Card = { artifactId: string; kind: ArtifactKind; title: string; path: string; created: boolean };

export const ArtifactCards = memo(function ArtifactCards({
  timeline,
  workspaceId,
  chatId,
  paneId,
  isStreaming,
}: ArtifactCardsProps) {
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const activity = useMemo(() => artifactActivity(timeline), [timeline]);
  useArtifactToolSync(activity, { runtimeUrl, paneId, isStreaming });
  const cards = useArtifactCards(activity, runtimeUrl);

  // The cards come once the reply is done; while it streams, the panel shows the work.
  if (isStreaming || cards.length === 0 || !chatId) return null;
  return (
    <div className="flex w-full flex-col gap-1.5">
      {cards.map((card) => (
        <ArtifactCard
          key={card.path}
          card={card}
          onOpen={paneId ? () => openArtifactInPane(paneId, card.artifactId) : undefined}
        />
      ))}
    </div>
  );
});

/** Created artifacts, then edited ones the registry knows, each once. */
function useArtifactCards(activity: ArtifactActivity, runtimeUrl: string | null): Card[] {
  const registry = useArtifacts(runtimeUrl, null, activity.edited.length > 0);
  return useMemo(() => {
    const created = activity.created.map(
      ({ artifactId, kind, report, title, path }): Card => ({
        artifactId,
        kind: artifactLook(kind, report),
        title,
        path,
        created: true,
      }),
    );
    if (activity.edited.length === 0) return created;
    const byPath = new Map((registry.data ?? []).map((summary) => [artifactFilePath(summary.path), summary]));
    const edited = activity.edited.flatMap((path): Card[] => {
      const summary = byPath.get(path);
      return summary
        ? [
            {
              artifactId: summary.artifact_id,
              kind: artifactLook(summary.kind, summary.report),
              title: summary.title,
              path,
              created: false,
            },
          ]
        : [];
    });
    return [...created, ...edited];
  }, [activity, registry.data]);
}

function ArtifactCard({ card, onOpen }: { card: Card; onOpen?: () => void }) {
  const { t } = useTranslation('chat');
  const body = (
    <>
      <ArtifactKindTile kind={card.kind} size="md" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground">{card.title}</span>
        <span className="block truncate text-xs text-muted-foreground" title={card.path}>
          {t(ARTIFACT_KIND_LABEL_KEYS[card.kind])}
          {' · '}
          {t(card.created ? 'artifact_card_created' : 'artifact_card_edited')}
        </span>
      </span>
      {onOpen && <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
    </>
  );
  const className = 'flex w-full items-center gap-3 rounded-xl border bg-card p-2 text-left';
  return onOpen ? (
    <button
      type="button"
      onClick={onOpen}
      title={t('artifact_open')}
      className={`${className} transition-colors hover:bg-hover focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring`}
    >
      {body}
    </button>
  ) : (
    <div className={className}>{body}</div>
  );
}

function useArtifactToolSync(
  activity: ArtifactActivity,
  { runtimeUrl, paneId, isStreaming }: { runtimeUrl: string | null; paneId?: string; isStreaming: boolean },
): void {
  const queryClient = useQueryClient();
  // Calls seen so far; null until the first render, whose calls are history.
  const seen = useRef<Set<string> | null>(null);
  const owner = useRef(Symbol('artifact-message'));

  useEffect(() => {
    publishArtifactsInProgress(
      owner.current,
      isStreaming ? [...activity.created.map((result) => result.path), ...activity.edited, ...activity.writing] : null,
    );
  }, [activity, isStreaming]);
  useEffect(() => {
    const message = owner.current;
    return () => publishArtifactsInProgress(message, null);
  }, []);

  useEffect(() => {
    const previous = seen.current;
    seen.current = new Set(activity.callIds);
    if (previous === null) return;
    if (activity.callIds.every((id) => previous.has(id))) return;
    invalidateArtifactLists(queryClient, runtimeUrl);
    const created = activity.created.filter((result) => !previous.has(result.callId)).at(-1);
    if (created && isStreaming && paneId) openArtifactInPane(paneId, created.artifactId);
  }, [activity, isStreaming, paneId, queryClient, runtimeUrl]);
}

