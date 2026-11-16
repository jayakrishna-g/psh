/**
 * Where artifacts show, and where a new chat can make or change one.
 *
 * The runtime offers the artifact tools only with this app attached to draw
 * them (`view_artifact` renders here). A Remote SSH Space's runtime runs on
 * another machine this app does not serve, so its chats get no artifact
 * tools; the actions that start an artifact chat (`startArtifactChat`) are
 * left out there rather than starting a chat that can't do what it says.
 */

import { useTranslation } from 'react-i18next';

import type { SpaceKind } from '@shared/space-types';

import { useActiveSpace } from '@/providers/space-provider';

export function canStartArtifactChats(kind: SpaceKind): boolean {
  return kind === 'local';
}

/** Whether the active Space's chats can make or change artifacts. */
export function useArtifactChatsAvailable(): boolean {
  return canStartArtifactChats(useActiveSpace().activeSpace.kind);
}

/** Says why there is nothing to start here, where the Artifacts page's kind tiles would be. */
export function ArtifactChatsUnavailableNote() {
  const { t } = useTranslation('chat');
  return (
    <p className="rounded-xl border border-border px-4 py-3 text-sm text-muted-foreground">
      {t('artifacts_need_local_space')}
    </p>
  );
}
