/**
 * Share an artifact as a read-only link on Cairnly web (`/share/artifact/<id>`).
 * Who can find it is the owner's choice, made when sharing and changeable
 * after: anyone with the link, or anyone with the link and everyone browsing
 * the Public page (where people like and copy it).
 *
 * Publishing uploads the artifact file as it is now; updating the link later
 * republishes the file as it is then, keeping its visibility. The popover is
 * the chat one's, with a "List in Public" switch before the link exists and
 * after.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { Share2Icon } from 'lucide-react';
import {
  deleteArtifactShare,
  fetchArtifactShare,
  setArtifactShareVisibility,
  shareArtifact,
} from 'cairnly-runtime-bindings/api';
import type { ArtifactShare, ArtifactVisibility } from 'cairnly-runtime-bindings/types';

import { notify } from '@/features/notifications/notification-toast';
import { useCloudAccount } from '@/providers/cloud-account';
import { shareArtifactErrorKey } from '@/features/share/share-error';
import { ShareLinkPopover } from '@/features/share/share-link-popover';
import { Button } from '@/ui/button';
import { Switch } from '@/ui/switch';
import { artifactShareQueryKey, invalidateArtifactLists } from './artifact-queries';

type ShareArtifactButtonProps = {
  /** The runtime holding the artifact. */
  runtimeUrl: string | null;
  artifactId: string;
  /** Just the icon, where space is tight (the Artifacts panel's bar). */
  compact?: boolean;
};

export function ShareArtifactButton({ runtimeUrl, artifactId, compact = false }: ShareArtifactButtonProps) {
  const { t, i18n } = useTranslation('chat');
  const queryClient = useQueryClient();
  const queryKey = artifactShareQueryKey(runtimeUrl, artifactId);
  // The choice for a link that does not exist yet; an existing link's switch changes it directly.
  const [listFirst, setListFirst] = useState(false);
  // Share links are hosted by Cairnly Cloud; hide sharing while not connected.
  const cloudConnected = Boolean(useCloudAccount());
  if (!cloudConnected) return null;

  return (
    <ShareLinkPopover
      subject="artifact"
      queryKey={queryKey}
      ready={Boolean(runtimeUrl)}
      load={() => fetchArtifactShare(runtimeUrl!, artifactId)}
      // Updating keeps the link's visibility; a new link starts as the switch says.
      publish={(existing) =>
        shareArtifact(runtimeUrl!, artifactId, existing ? {} : { visibility: listFirst ? 'public' : 'link' })
      }
      remove={() => deleteArtifactShare(runtimeUrl!, artifactId)}
      errorKey={shareArtifactErrorKey}
      onChanged={() => invalidateArtifactLists(queryClient, runtimeUrl)}
      snapshot={(share) =>
        t('share_artifact_snapshot', { time: new Date(share.updated_at).toLocaleString(i18n.language) })
      }
      beforePublish={<ListInPublicSwitch checked={listFirst} onCheckedChange={setListFirst} />}
      extra={(share) => (
        <PublicSwitch
          share={share}
          queryKey={queryKey}
          setVisibility={(visibility) => setArtifactShareVisibility(runtimeUrl!, artifactId, visibility)}
          onChanged={() => invalidateArtifactLists(queryClient, runtimeUrl)}
        />
      )}
      trigger={(label) =>
        compact ? (
          <Button variant="ghost" size="icon-sm" disabled={!runtimeUrl} title={label} aria-label={label}>
            <Share2Icon size="1em" />
          </Button>
        ) : (
          <Button variant="outline" size="xs" disabled={!runtimeUrl} title={label} aria-label={label}>
            <Share2Icon size="1em" />
            <span>{label}</span>
          </Button>
        )
      }
    />
  );
}

/** The switch itself: "Anyone with the link" when off, "…and listed in Public" when on. */
function ListInPublicSwitch({
  checked,
  onCheckedChange,
  disabled = false,
  summary,
  error,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  /** What people made of it, once it is listed. */
  summary?: string | null;
  error?: string | null;
}) {
  const { t } = useTranslation('chat');
  return (
    <div className="flex items-start justify-between gap-3 rounded-md border border-border/60 px-2.5 py-2">
      <div className="min-w-0 space-y-0.5">
        <p className="text-xs font-medium">{t('share_artifact_public')}</p>
        <p className="text-2xs text-muted-foreground">{t('share_artifact_public_detail')}</p>
        {summary && <p className="text-2xs text-muted-foreground">{summary}</p>}
        {error && (
          <p role="alert" className="text-2xs text-destructive">
            {error}
          </p>
        )}
      </div>
      <Switch
        checked={checked}
        disabled={disabled}
        onCheckedChange={onCheckedChange}
        aria-label={t('share_artifact_public')}
      />
    </div>
  );
}

function PublicSwitch({
  share,
  queryKey,
  setVisibility,
  onChanged,
}: {
  share: ArtifactShare;
  queryKey: QueryKey;
  setVisibility: (visibility: ArtifactVisibility) => Promise<ArtifactShare>;
  onChanged: () => void;
}) {
  const { t } = useTranslation('chat');
  const queryClient = useQueryClient();
  const change = useMutation({
    mutationFn: setVisibility,
    onSuccess: (next) => {
      queryClient.setQueryData<{ share: ArtifactShare | null }>(queryKey, { share: next });
      onChanged();
      notify.success(t(next.visibility === 'public' ? 'share_artifact_now_public' : 'share_artifact_now_link'));
    },
  });
  const isPublic = share.visibility === 'public';

  return (
    <ListInPublicSwitch
      checked={isPublic}
      disabled={change.isPending || Boolean(share.expired)}
      onCheckedChange={(checked) => change.mutate(checked ? 'public' : 'link')}
      summary={
        isPublic
          ? t('share_artifact_reactions', {
              likes: share.likes ?? 0,
              dislikes: share.dislikes ?? 0,
              forks: share.forks ?? 0,
            })
          : null
      }
      error={change.error ? t(shareArtifactErrorKey(change.error)) : null}
    />
  );
}
