/**
 * "Make a copy" of a shared artifact: the runtime copies it into the user's
 * own artifacts, where they can open it, edit it with Cairnly, share it or delete
 * it like anything they made. The toast offers to open the copy.
 */

import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { cloneSharedArtifact } from 'cairnly-runtime-bindings/api';
import type { ArtifactDetail } from 'cairnly-runtime-bindings/types';

import { notify } from '@/features/notifications/notification-toast';
import { shareArtifactErrorKey } from '@/features/share/share-error';
import { useRuntimeUrl } from '@/providers/host-state-provider';
import { invalidateArtifactLists } from './artifact-queries';
import { settle } from '@/lib/settle';

/** `copy(shareId)` resolves to the copy, or null when it failed (already told the user). */
export function useCopySharedArtifact(): {
  copy: (shareId: string) => Promise<ArtifactDetail | null>;
  /** The share being copied right now, if any. */
  copying: string | null;
} {
  const { t } = useTranslation('chat');
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const runtimeUrl = useRuntimeUrl();
  const [copying, setCopying] = useState<string | null>(null);

  const copy = useCallback(
    async (shareId: string) => {
      if (!runtimeUrl) return null;
      setCopying(shareId);
      const copied = await settle(async () => {
        const created = await cloneSharedArtifact(runtimeUrl, shareId);
        invalidateArtifactLists(queryClient, runtimeUrl);
        notify.success(t('artifact_copy_done', { title: created.title }), {
          description: t('artifact_copy_done_hint'),
          action: {
            label: t('artifact_copy_open'),
            onClick: () =>
              void navigate({ to: '/artifacts/view/$artifactId', params: { artifactId: created.artifact_id } }),
          },
        });
        return created;
      });
      if (!copied.ok) {
        const reason = shareArtifactErrorKey(copied.error);
        notify.danger(t('artifact_copy_failed'), {
          description: reason === 'share_artifact_failed' ? undefined : t(reason),
        });
      }
      setCopying(null);
      return copied.ok ? copied.value : null;
    },
    [navigate, queryClient, runtimeUrl, t],
  );

  return { copy, copying };
}
