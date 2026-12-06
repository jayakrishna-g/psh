/**
 * What an artifact chat is for, shown where the user types and in the chat
 * once sent: "Creating a poster", "Forking “AI Day”", "Editing “Q4 deck”".
 *
 * - `ArtifactIntentPill` sits above the New Chat composer while the chat is
 *   about an artifact; dismissing it makes the chat a plain one.
 * - `ArtifactRequestChip` stands in a sent message for the instructions the
 *   first message carries to the agent (`parseArtifactRequest`).
 */

import { useTranslation } from 'react-i18next';
import { XIcon } from 'lucide-react';
import type { ArtifactKind } from 'cairnly-runtime-bindings/types';

import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import { ArtifactKindIcon, ArtifactKindTile } from './ArtifactKindIcon';
import type { ArtifactIntent } from './artifact-intent';
import {
  ARTIFACT_CATEGORIES,
  artifactCategory,
  artifactLook,
  type ArtifactCategory,
  type ArtifactRequest,
} from './artifact-kinds';
import { useArtifactLibrary, useSharedArtifact } from './artifact-queries';

type Translate = (key: string, options?: Record<string, unknown>) => string;

function intentLabel(
  t: Translate,
  mode: 'create' | 'fork' | 'edit',
  details: { category: ArtifactCategory; title?: string; owner?: string },
): string {
  if (mode === 'create') return t(`artifact_intent_create_${details.category}`);
  const title = details.title ?? t('artifact_intent_untitled');
  if (mode === 'edit') return t('artifact_intent_edit', { title });
  return details.owner ? t('artifact_intent_fork_by', { title, name: details.owner }) : t('artifact_intent_fork', { title });
}

/** The artifact an intent is about: its kind and title, once known. */
function useIntentSubject(intent: ArtifactIntent): { kind: ArtifactKind; title?: string; owner?: string } {
  const library = useArtifactLibrary();
  const shared = useSharedArtifact(intent.mode === 'remix' ? intent.shareId : '', intent.mode === 'remix');
  if (intent.mode === 'create') return { kind: ARTIFACT_CATEGORIES[intent.category].kind };
  if (intent.mode === 'remix') {
    const artifact = shared.data;
    return {
      kind: artifact ? artifactLook(artifact.kind, artifact.report) : 'document',
      title: artifact?.title,
      owner: artifact && !artifact.is_owner ? (artifact.owner_name ?? undefined) : undefined,
    };
  }
  const artifact = library.data?.find((item) => item.artifact_id === intent.artifactId);
  return { kind: artifact ? artifactLook(artifact.kind, artifact.report) : 'document', title: artifact?.title };
}

export function ArtifactIntentPill({ intent, onDismiss }: { intent: ArtifactIntent; onDismiss: () => void }) {
  const { t } = useTranslation('chat');
  const subject = useIntentSubject(intent);
  const mode = intent.mode === 'remix' ? 'fork' : intent.mode;
  return (
    <div
      role="status"
      data-artifact-intent={intent.mode}
      className="mb-2 flex items-center gap-3 rounded-xl border border-border bg-background py-2 pl-2.5 pr-2 shadow-xs animate-in fade-in slide-in-from-bottom-1 duration-150"
    >
      <ArtifactKindTile kind={subject.kind} size="md" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="block truncate text-sm font-medium leading-5 text-foreground">
          {intentLabel(t, mode, { category: artifactCategory(subject.kind), ...subject })}
        </span>
        <span className="block truncate text-xs leading-4 text-muted-foreground">{t(`artifact_intent_${mode}_hint`)}</span>
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        className="shrink-0 text-muted-foreground hover:text-foreground"
        onClick={onDismiss}
        aria-label={t('artifact_intent_dismiss')}
        title={t('artifact_intent_dismiss')}
      >
        <XIcon size="1em" />
      </Button>
    </div>
  );
}

export function ArtifactRequestChip({ request, className }: { request: ArtifactRequest; className?: string }) {
  const { t } = useTranslation('chat');
  return (
    <span
      data-artifact-request={request.mode}
      className={cn(
        'inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-background/70 py-0.5 pl-1 pr-2 text-xs font-medium text-foreground',
        className,
      )}
    >
      <ArtifactKindIcon kind={request.kind} glow={false} className="size-4 shrink-0" />
      <span className="truncate">
        {intentLabel(t, request.mode, { category: artifactCategory(request.kind), title: request.title, owner: request.owner })}
      </span>
    </span>
  );
}
