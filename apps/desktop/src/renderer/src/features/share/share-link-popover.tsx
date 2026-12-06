/**
 * The "Share" popover for anything published to Cairnly web as a read-only link:
 * a chat (`ShareChatButton`) or an artifact (`ShareArtifactButton`).
 *
 * The runtime publishes the snapshot under the signed-in user and returns the
 * permalink. Sharing again refreshes the same link; deleting the link stops it
 * working for everyone. Share state is runtime data (React Query), fetched
 * only while the popover is open.
 *
 * Copy comes from the `chat` namespace as `share_<subject>_<suffix>`, one key
 * per entry of `SHARE_LINK_COPY`, so every subject words the same controls.
 */

import { useState, type ReactElement, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useMutation, useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  Link2OffIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  Share2Icon,
} from 'lucide-react';

import { copyText } from '@/hooks/use-clipboard';
import { getElectronAPI } from '@/lib/rpc';
import { notify } from '@/features/notifications/notification-toast';
import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/ui/popover';

export type ShareLinkSubject = 'chat' | 'artifact';

/** The `share_<subject>_<suffix>` keys the popover reads; `''` is the trigger label. */
export const SHARE_LINK_COPY = [
  '',
  'title',
  'description',
  'access',
  'access_detail',
  'includes',
  'retention_note',
  'loading',
  'create',
  'creating',
  'update',
  'updating',
  'update_hint',
  'expires',
  'expired',
  'link_label',
  'copy_link',
  'link_copied',
  'open',
  'delete',
  'deleting',
  'deleted',
  'failed',
] as const;

export type ShareLink = {
  url: string;
  updated_at: string;
  expires_at?: string | null;
  expired?: boolean;
};

type ShareLinkPopoverProps<S extends ShareLink> = {
  subject: ShareLinkSubject;
  queryKey: QueryKey;
  /** False until the runtime is reachable; nothing is fetched or published before. */
  ready: boolean;
  load: () => Promise<{ share: S | null }>;
  /** Publishes the snapshot; given the existing share when updating, null when creating the link. */
  publish: (existing: S | null) => Promise<S>;
  remove: () => Promise<{ share: S | null }>;
  /** Maps a failure to a localized key (see `share-error.ts`). */
  errorKey: (error: unknown) => string;
  /** What the link currently shows, e.g. "12 messages · updated …". */
  snapshot: (share: S) => string;
  /** A caveat shown under the controls, e.g. a reply still streaming. */
  note?: string | null;
  /** The trigger, given its localized label; rendered as the popover anchor. */
  trigger: (label: string) => ReactElement;
  /** More controls for an existing link, under its details (artifacts: the Public switch). */
  extra?: (share: S) => ReactNode;
  /** Choices to make before the link exists (artifacts: list it in Public), above the create button. */
  beforePublish?: ReactNode;
  /** Called after a link is created, updated or deleted. */
  onChanged?: () => void;
};

export function ShareLinkPopover<S extends ShareLink>({
  subject,
  queryKey,
  ready,
  load,
  publish: publishShare,
  remove,
  errorKey,
  snapshot,
  note,
  trigger,
  extra,
  beforePublish,
  onChanged,
}: ShareLinkPopoverProps<S>) {
  const { t, i18n } = useTranslation('chat');
  const copy = (suffix: (typeof SHARE_LINK_COPY)[number]) => (suffix ? `share_${subject}_${suffix}` : `share_${subject}`);
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const status = useQuery<{ share: S | null }>({
    queryKey,
    queryFn: load,
    enabled: open && ready,
    retry: false,
    staleTime: 30_000,
  });

  const copyLink = async (share: S): Promise<boolean> => {
    if (!(await copyText(share.url))) return false;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
    return true;
  };

  const publish = useMutation<S, Error, S | null>({
    mutationFn: publishShare,
    onSuccess: (share) => {
      queryClient.setQueryData<{ share: S | null }>(queryKey, { share });
      onChanged?.();
      // Not awaited: a slow or refused clipboard must not hold the button in
      // its pending state once the link exists.
      void copyLink(share).then((copiedLink) => {
        if (copiedLink) notify.success(t(copy('link_copied')));
      });
    },
  });

  const deleteLink = useMutation({
    mutationFn: remove,
    onSuccess: (next) => {
      queryClient.setQueryData<{ share: S | null }>(queryKey, next);
      onChanged?.();
      notify.success(t(copy('deleted')));
    },
  });

  // Each action clears the other's failure, so the popover only ever shows
  // the outcome of the latest action.
  const runPublish = (existing: S | null) => {
    deleteLink.reset();
    publish.mutate(existing);
  };
  const runDelete = () => {
    publish.reset();
    deleteLink.mutate();
  };

  const share = status.data?.share ?? null;
  const expiresOn = share?.expires_at
    ? new Date(share.expires_at).toLocaleDateString(i18n.language, { year: 'numeric', month: 'short', day: 'numeric' })
    : null;
  const busy = publish.isPending || deleteLink.isPending;
  const error = publish.error ?? deleteLink.error ?? status.error;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          publish.reset();
          deleteLink.reset();
        }
      }}
    >
      <PopoverTrigger render={trigger(t(copy('')))} />
      <PopoverContent
        align="end"
        className="w-80 space-y-3 p-3"
        // The clipboard fallback focuses a temporary textarea outside the
        // popover; that must not dismiss it. Clicking outside still does.
        onFocusOutside={(event) => event.preventDefault()}
      >
        <div className="space-y-1">
          <h3 className="text-sm font-medium">{t(copy('title'))}</h3>
          <p className="text-xs text-muted-foreground">{t(copy('description'))}</p>
        </div>

        {/* Who can open the link, stated up front whether or not it exists yet. */}
        <div className="flex items-start gap-2 rounded-md border border-border/60 bg-muted/40 px-2.5 py-2">
          <GlobeIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <div className="min-w-0 space-y-0.5">
            <p className="text-xs font-medium">{t(copy('access'))}</p>
            <p className="text-2xs text-muted-foreground">{t(copy('access_detail'))}</p>
          </div>
        </div>

        {status.isLoading ? (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <LoaderCircleIcon className="h-3.5 w-3.5 animate-spin" />
            {t(copy('loading'))}
          </p>
        ) : share ? (
          <div className="space-y-2">
            <div className="flex items-center gap-1.5">
              <Input
                readOnly
                value={share.url}
                aria-label={t(copy('link_label'))}
                className="h-7 min-w-0 flex-1 text-xs"
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button
                variant="outline"
                size="icon-sm"
                className="shrink-0 [&_svg]:size-3.5"
                onClick={() => void copyLink(share)}
                title={copied ? t(copy('link_copied')) : t(copy('copy_link'))}
                aria-label={t(copy('copy_link'))}
              >
                {copied ? <CheckIcon size="1em" /> : <CopyIcon size="1em" />}
              </Button>
            </div>
            <p className="text-2xs text-muted-foreground">
              {snapshot(share)}
              {' · '}
              {t(copy('update_hint'))}
            </p>
            {expiresOn && (
              <p className={share.expired ? 'text-2xs text-destructive' : 'text-2xs text-muted-foreground'}>
                {t(share.expired ? copy('expired') : copy('expires'), { date: expiresOn })}
              </p>
            )}
            {extra?.(share)}
            <div className="flex flex-wrap items-center gap-1.5">
              <Button size="xs" variant="secondary" disabled={busy} onClick={() => runPublish(share)}>
                {publish.isPending ? <LoaderCircleIcon size="1em" className="animate-spin" /> : <RefreshCwIcon size="1em" />}
                {publish.isPending ? t(copy('updating')) : t(copy('update'))}
              </Button>
              <Button size="xs" variant="ghost" onClick={() => void getElectronAPI().openExternalUrl(share.url)}>
                <ExternalLinkIcon size="1em" />
                {t(copy('open'))}
              </Button>
            </div>
            <div className="flex justify-end border-t border-border/60 pt-2">
              <Button
                size="xs"
                variant="ghost"
                className="text-destructive hover:text-destructive"
                disabled={busy}
                onClick={runDelete}
              >
                {deleteLink.isPending ? <LoaderCircleIcon size="1em" className="animate-spin" /> : <Link2OffIcon size="1em" />}
                {deleteLink.isPending ? t(copy('deleting')) : t(copy('delete'))}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-2xs text-muted-foreground">
              {t(copy('includes'))} {t(copy('retention_note'))}
            </p>
            {beforePublish}
            <Button size="xs" className="w-full" disabled={busy || !ready} onClick={() => runPublish(null)}>
              {publish.isPending ? <LoaderCircleIcon size="1em" className="animate-spin" /> : <Share2Icon size="1em" />}
              {publish.isPending ? t(copy('creating')) : t(copy('create'))}
            </Button>
          </div>
        )}

        {note && <p className="text-2xs text-muted-foreground">{note}</p>}
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {t(errorKey(error))}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}
