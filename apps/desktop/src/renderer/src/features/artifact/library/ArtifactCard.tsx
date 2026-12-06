/**
 * The Artifacts page's two ways of showing an artifact: a card in the grid
 * (a live thumbnail, the kind's tile, the title and where it came from) and a
 * row in the list. Both take the same entry, built once per artifact by the
 * page. Cards use the app's glossy card (`cairnly-glossy-card`), so the page
 * reads as one family with the rest of the app.
 */

import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { GlobeIcon, LinkIcon, LockIcon } from 'lucide-react';

import { useTimestampCopy } from '@/hooks/use-timestamp-copy';
import { formatTimestamp } from '@/lib/date';
import { ArtifactKindTile } from '../ArtifactKindIcon';
import { ARTIFACT_KIND_LABEL_KEYS } from '../artifact-icons';
import type { LibraryItem } from './library-model';

export type ArtifactEntry = LibraryItem & {
  key: string;
  /** Where it lives or came from: its project and chat, or who shared it. */
  source: ReactNode;
  sharing: 'link' | 'public' | null;
  thumbnail: ReactNode;
  /** Likes, dislikes and copies of a public artifact; shown beside the card, never inside its open button. */
  reactions?: ReactNode;
  onOpen: () => void;
  /** A menu trigger, shown on hover in the grid and always in the list. */
  actions?: ReactNode;
};

function SharingBadge({ sharing, overlay = false }: { sharing: 'link' | 'public'; overlay?: boolean }) {
  const { t } = useTranslation('chat');
  return (
    <span
      className={
        overlay
          ? 'inline-flex items-center gap-1 rounded-md border border-border/60 bg-background/90 px-1.5 py-0.5 text-2xs font-medium text-foreground shadow-elevation-1 backdrop-blur-sm'
          : 'inline-flex items-center gap-1 text-xs text-muted-foreground'
      }
    >
      {sharing === 'public' ? <GlobeIcon className="size-3" aria-hidden /> : <LinkIcon className="size-3" aria-hidden />}
      {t(sharing === 'public' ? 'artifact_public' : 'artifact_shared')}
    </span>
  );
}

export function ArtifactCard({ entry }: { entry: ArtifactEntry }) {
  const { t } = useTranslation('chat');
  const timestampCopy = useTimestampCopy();
  return (
    <article className="cairnly-glossy-card group relative flex flex-col overflow-hidden rounded-xl border p-1.5 hover:-translate-y-0.5 has-focus-visible:ring-2 has-focus-visible:ring-ring motion-reduce:hover:translate-y-0">
      <button type="button" onClick={entry.onOpen} className="flex flex-col items-stretch text-left focus-visible:outline-hidden">
        <span className="relative block aspect-16/10 w-full overflow-hidden rounded-lg border border-border/60 bg-muted/40">
          {entry.thumbnail}
          {entry.sharing && (
            <span className="absolute left-2 top-2">
              <SharingBadge sharing={entry.sharing} overlay />
            </span>
          )}
        </span>
        <span className="flex min-w-0 items-center gap-2.5 px-1 pb-0.5 pt-2.5">
          <ArtifactKindTile kind={entry.kind} size="md" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium leading-5 text-foreground" title={entry.title}>
              {entry.title}
            </span>
            <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
              <span className="min-w-0 truncate">{entry.source ?? t(ARTIFACT_KIND_LABEL_KEYS[entry.kind])}</span>
              <span aria-hidden>·</span>
              <span className="shrink-0 tabular-nums">{formatTimestamp(entry.updatedAt, timestampCopy)}</span>
            </span>
          </span>
        </span>
      </button>
      {entry.reactions && <div className="px-1 pb-0.5 pt-1">{entry.reactions}</div>}
      {entry.actions && (
        <div className="absolute right-3 top-3 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100 has-data-popup-open:opacity-100">
          {entry.actions}
        </div>
      )}
    </article>
  );
}

/** The gallery's columns: as many cards as fit at about 14rem each. */
export const ARTIFACT_GRID = 'grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-4';

export function ArtifactGrid({ entries }: { entries: readonly ArtifactEntry[] }) {
  return (
    <div className={ARTIFACT_GRID}>
      {entries.map((entry) => (
        <ArtifactCard key={entry.key} entry={entry} />
      ))}
    </div>
  );
}

/** How an artifact is shared, as an icon: public, by link, or only yours. */
function SharingIcon({ sharing }: { sharing: 'link' | 'public' | null }) {
  const { t } = useTranslation('chat');
  const label = t(sharing === 'public' ? 'artifact_public' : sharing === 'link' ? 'artifact_shared' : 'artifact_private');
  const Icon = sharing === 'public' ? GlobeIcon : sharing === 'link' ? LinkIcon : LockIcon;
  return <Icon className="size-3.5 shrink-0" aria-label={label} role="img" />;
}

/**
 * The list view: one quiet row per artifact (the kind's tile, the title, where
 * it came from, how it is shared and when it was last edited), as a list
 * rather than a table so it reads like the rest of the app's lists.
 */
export function ArtifactList({ entries }: { entries: readonly ArtifactEntry[] }) {
  const { t } = useTranslation('chat');
  const timestampCopy = useTimestampCopy();
  return (
    <ul className="-mx-2 flex flex-col">
      {entries.map((entry) => (
        <li
          key={entry.key}
          className="group flex min-w-0 items-center gap-3 rounded-xl px-2 py-1.5 transition-colors hover:bg-hover has-focus-visible:bg-hover"
        >
          <button
            type="button"
            onClick={entry.onOpen}
            className="flex min-w-0 flex-1 items-center gap-3.5 rounded-lg text-left focus-visible:outline-hidden"
          >
            <ArtifactKindTile kind={entry.kind} size="lg" />
            <span className="min-w-0 truncate text-sm text-foreground" title={entry.title}>
              {entry.title}
            </span>
            {entry.source && (
              <span className="hidden min-w-0 shrink truncate text-sm text-muted-foreground md:block">{entry.source}</span>
            )}
          </button>
          {entry.reactions && <span className="hidden shrink-0 md:block">{entry.reactions}</span>}
          <span className="flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground">
            <SharingIcon sharing={entry.sharing} />
            <span aria-hidden>·</span>
            <span className="tabular-nums">
              {t('artifact_edited', { time: formatTimestamp(entry.updatedAt, timestampCopy) })}
            </span>
          </span>
          <span className="shrink-0">{entry.actions}</span>
        </li>
      ))}
    </ul>
  );
}
