/**
 * Deleting an artifact, from the Artifacts page or its full-page view.
 *
 * Artifacts outlive their workspaces, so this is how one goes away: after a
 * confirmation, the runtime removes its share link (if any), its file and its
 * registry entry. A link that cannot be removed (signed out, offline) keeps
 * the artifact, so no orphaned public link is left behind.
 */

import { useCallback, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { deleteArtifact } from 'cairnly-runtime-bindings/api';

import { notify } from '@/features/notifications/notification-toast';
import { shareArtifactErrorKey } from '@/features/share/share-error';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { invalidateArtifactLists } from './artifact-queries';

type DeleteTarget = { artifactId: string; title: string; shared: boolean };

/** `remove(target)` resolves true once deleted; render `dialog` once. */
export function useDeleteArtifact(runtimeUrl: string | null): {
  remove: (target: DeleteTarget) => Promise<boolean>;
  dialog: ReactNode;
} {
  const { t } = useTranslation('chat');
  const queryClient = useQueryClient();
  const { confirm, confirmDialog } = useConfirmDialog();

  const remove = useCallback(
    async ({ artifactId, title, shared }: DeleteTarget) => {
      if (!runtimeUrl) return false;
      const confirmed = await confirm({
        title: t('artifact_delete_title'),
        description: t(shared ? 'artifact_delete_shared_description' : 'artifact_delete_description', { title }),
        confirmLabel: t('artifact_delete'),
        variant: 'destructive',
      });
      if (!confirmed) return false;
      try {
        await deleteArtifact(runtimeUrl, artifactId);
      } catch (error) {
        // A link that could not be removed says why (signed out, offline, ...).
        const reason = shareArtifactErrorKey(error);
        notify.danger(t('artifact_delete_failed'), {
          description: reason === 'share_artifact_failed' ? undefined : t(reason),
        });
        return false;
      }
      invalidateArtifactLists(queryClient, runtimeUrl);
      notify.success(t('artifact_deleted'));
      return true;
    },
    [confirm, queryClient, runtimeUrl, t],
  );

  return { remove, dialog: confirmDialog };
}
