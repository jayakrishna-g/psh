/**
 * The Artifacts page: everything the user has made with the agent (docs and
 * reports, slide decks, posters, dashboards and web pages) in one place, plus
 * the public gallery of what others shared, and a way to start a new one.
 *
 * Each artifact is a file in the runtime data dir that outlives the workspace
 * that made it, so the page lists everything (`GET /api/artifacts`), shows each
 * as a live thumbnail (or a row in the list view), opens one full page, goes
 * back to the chat that made it to keep working on it (while that chat
 * exists), forks it to change a copy in a new chat, and is where an artifact
 * is deleted. Anything in the public gallery can be copied into the user's
 * artifacts, or forked the same way. Making or forking one goes to the New
 * Chat page, whose composer takes the request. Colours come from the theme
 * (the category tokens behind `ArtifactKindIcon`), so the page follows the app
 * in every theme.
 */

import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from '@tanstack/react-router';
import {
  CloudOffIcon,
  CopyIcon,
  EllipsisIcon,
  EllipsisVerticalIcon,
  ExternalLinkIcon,
  GitForkIcon,
  LayersIcon,
  LinkIcon,
  MessageSquareIcon,
  SearchXIcon,
  Trash2Icon,
} from 'lucide-react';
import type { ArtifactLibraryItem, PublicArtifact } from 'cairnly-runtime-bindings/types';

import { notify } from '@/features/notifications/notification-toast';
import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import { copyText } from '@/hooks/use-clipboard';
import { getElectronAPI } from '@/lib/rpc';
import { useRuntimeUrl } from '@/providers/host-state-provider';
import { Avatar, AvatarFallback } from '@/ui/avatar';
import { Button } from '@/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { EmptyState } from '@/ui/empty-state';
import { PageHeader } from '@/ui/page-header';
import { Skeleton } from '@/ui/skeleton';
import { useArtifactLibrary, usePublicArtifacts } from '../artifact-queries';
import { artifactLook } from '../artifact-kinds';
import { ArtifactChatsUnavailableNote, useArtifactChatsAvailable } from '../artifact-availability';
import { ArtifactReactions } from '../ArtifactReactions';
import { openArtifactInChat, startArtifactChat } from '../open-artifact-in-chat';
import { useCopySharedArtifact } from '../use-copy-artifact';
import { useDeleteArtifact } from '../use-delete-artifact';
import { useVoteOnSharedArtifact } from '../use-vote-artifact';
import { ARTIFACT_GRID, ArtifactGrid, ArtifactList, type ArtifactEntry } from './ArtifactCard';
import { LibraryThumbnail, SharedThumbnail } from './ArtifactThumbnail';
import { ArtifactsToolbar, type LibraryScope } from './ArtifactsToolbar';
import { CreateArtifactStrip } from './CreateArtifactStrip';
import { LibraryGroupHeading } from './LibraryGroupHeading';
import {
  LIBRARY_SORTS,
  PUBLIC_SORTS,
  categoryCounts,
  dateSections,
  inCategory,
  matchesQuery,
  sortItems,
  type LibraryFilter,
  type LibrarySort,
  type LibraryView,
} from './library-model';
import { settleSync } from '@/lib/settle';

/** Empty and no-match states sit in a dashed frame, as in the Store. */
const EMPTY_FRAME = 'min-h-48 rounded-xl border border-dashed';


/** A per-viewer choice remembered across visits; storage may be unavailable, so it is best effort. */
function useRememberedChoice<T extends string>(key: string, allowed: readonly T[], fallback: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    const settled = settleSync(() => {
      const stored = window.localStorage.getItem(key);
      return allowed.includes(stored as T) ? (stored as T) : fallback;
    });
    return settled.ok ? settled.value : fallback;
  });
  const remember = useCallback(
    (next: T) => {
      setValue(next);
      try {
        window.localStorage.setItem(key, next);
      } catch {
        // Not remembered; the choice still applies now.
      }
    },
    [key],
  );
  return [value, remember];
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (parts.length > 1 ? `${parts[0]![0]}${parts.at(-1)![0]}` : (parts[0] ?? '?').slice(0, 2)).toUpperCase();
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function ArtifactsPage() {
  const { t, i18n } = useTranslation('chat');
  const navigate = useNavigate();
  const runtimeUrl = useRuntimeUrl();
  // Not in a Remote SSH Space: its chats get no artifact tools.
  const artifactChats = useArtifactChatsAvailable();
  const [scope, setScope] = useState<LibraryScope>('mine');
  const [filter, setFilter] = useState<LibraryFilter>('all');
  const [search, setSearch] = useState('');
  const [mineSort, setMineSort] = useRememberedChoice<LibrarySort>('cairnly.artifacts.sort', LIBRARY_SORTS, 'updated');
  // The public gallery opens most popular first, and remembers its own order.
  const [publicSort, setPublicSort] = useRememberedChoice<LibrarySort>('cairnly.artifacts.publicSort', PUBLIC_SORTS, 'popular');
  const sort = scope === 'mine' ? mineSort : publicSort;
  const setSort = scope === 'mine' ? setMineSort : setPublicSort;
  const [view, setView] = useRememberedChoice<LibraryView>('cairnly.artifacts.view.v2', ['grid', 'list'], 'list');
  const copies = useCopySharedArtifact();
  const copyShared = copies.copy;
  const votes = useVoteOnSharedArtifact();
  const castVote = votes.vote;

  const library = useArtifactLibrary();
  // The whole gallery, filtered here, so the kind chips can count it.
  const gallery = usePublicArtifacts(null, scope === 'public');
  const deletion = useDeleteArtifact(runtimeUrl);
  const removeArtifact = deletion.remove;
  const workspaces = useWorkspaces();
  const workspaceLabels = useMemo(
    () => new Map((workspaces.data ?? []).map((workspace) => [workspace.id, workspace.label])),
    [workspaces.data],
  );

  const mine = useMemo(
    () =>
      (library.data ?? []).map((item): ArtifactEntry => {
        const project = item.workspace_id ? workspaceLabels.get(item.workspace_id) : undefined;
        return {
          key: item.artifact_id,
          kind: artifactLook(item.kind, item.report),
          title: item.title,
          updatedAt: item.updated_at,
          createdAt: item.created_at,
          searchText: [project, item.chat_title, fileName(item.path), item.source?.title, item.source?.owner_name],
          source: project ?? item.chat_title ?? (item.source ? t('artifact_copy_of', { title: item.source.title }) : null),
          sharing: item.share?.visibility ?? null,
          thumbnail: (
            <LibraryThumbnail
              runtimeUrl={runtimeUrl}
              artifactId={item.artifact_id}
              kind={item.kind}
              title={item.title}
              exists={item.exists}
              updatedAt={item.updated_at}
              assetCount={item.asset_count}
            />
          ),
          onOpen: () => void navigate({ to: '/artifacts/view/$artifactId', params: { artifactId: item.artifact_id } }),
          actions: (
            <MineMenu
              item={item}
              // The chat can only be opened while its workspace is still listed.
              projectListed={project !== undefined}
              overlay={view === 'grid'}
              onFork={
                artifactChats ? () => startArtifactChat(navigate, { mode: 'fork', artifactId: item.artifact_id }) : undefined
              }
              onDelete={() =>
                void removeArtifact({ artifactId: item.artifact_id, title: item.title, shared: item.share != null })
              }
            />
          ),
        };
      }),
    [artifactChats, library.data, navigate, removeArtifact, runtimeUrl, t, view, workspaceLabels],
  );

  const shared = useMemo(
    () =>
      (gallery.data?.items ?? []).map((item): ArtifactEntry => ({
        key: item.share_id,
        kind: artifactLook(item.kind, item.report),
        title: item.title,
        updatedAt: item.updated_at,
        createdAt: item.created_at,
        searchText: [item.owner_name],
        source: <Owner item={item} />,
        sharing: 'public',
        thumbnail: <SharedThumbnail shareId={item.share_id} kind={item.kind} title={item.title} updatedAt={item.updated_at} />,
        reactions: (
          <ArtifactReactions
            likes={item.likes}
            dislikes={item.dislikes}
            forks={item.forks}
            myVote={item.my_vote}
            // Your own artifact shows its counts; a vote on its way holds the buttons.
            canVote={!item.is_owner && votes.voting !== item.share_id}
            onVote={(value) => castVote(item.share_id, value, item.my_vote)}
          />
        ),
        onOpen: () => void navigate({ to: '/artifacts/shared/$shareId', params: { shareId: item.share_id } }),
        actions: (
          <PublicMenu
            url={item.url}
            overlay={view === 'grid'}
            onFork={artifactChats ? () => startArtifactChat(navigate, { mode: 'remix', shareId: item.share_id }) : undefined}
            onCopy={() => void copyShared(item.share_id)}
          />
        ),
      })),
    [artifactChats, castVote, copyShared, gallery.data, navigate, view, votes.voting],
  );

  const query = scope === 'mine' ? library : gallery;
  const all = scope === 'mine' ? mine : shared;
  const searched = all.filter((entry) => matchesQuery(entry, search));
  const counts = categoryCounts(searched);
  const visible = sortItems(
    searched.filter((entry) => inCategory(entry.kind, filter)),
    sort,
    i18n.language,
  );
  const filtered = search.trim() !== '' || filter !== 'all';
  const clearFilters = () => {
    setSearch('');
    setFilter('all');
  };

  let content: ReactNode;
  if (query.isLoading) {
    content = <LibrarySkeleton view={view} />;
  } else if (query.isError) {
    content = <EmptyState icon={CloudOffIcon} title={t('artifacts_load_failed')} className={EMPTY_FRAME} />;
  } else if (all.length === 0) {
    content =
      scope === 'mine' ? (
        <EmptyState
          icon={LayersIcon}
          title={t('artifacts_empty_title')}
          description={t('artifacts_library_empty_description')}
          className={EMPTY_FRAME}
        />
      ) : (
        <EmptyState
          icon={LayersIcon}
          title={t('artifacts_public_empty')}
          description={t('artifacts_public_hint')}
          className={EMPTY_FRAME}
        />
      );
  } else if (visible.length === 0) {
    content = (
      <EmptyState
        className={EMPTY_FRAME}
        icon={SearchXIcon}
        title={t('artifacts_no_matches')}
        description={t('artifacts_no_matches_hint')}
        actions={
          filtered ? (
            <Button size="sm" variant="outline" onClick={clearFilters}>
              {t('artifacts_clear_filters')}
            </Button>
          ) : undefined
        }
      />
    );
  } else {
    const Items = view === 'list' ? ArtifactList : ArtifactGrid;
    content =
      // Dates group by recency; a name or popularity order is one flat list.
      sort === 'title' || sort === 'popular' ? (
        <Items entries={visible} />
      ) : (
        <div className={view === 'list' ? 'flex flex-col gap-6' : 'flex flex-col gap-8'}>
          {dateSections(visible, sort === 'updated' ? 'updatedAt' : 'createdAt', new Date(), i18n.language).map((section) => (
            <section key={section.key} aria-labelledby={`artifact-section-${section.key}`} className="flex flex-col gap-2">
              <LibraryGroupHeading
                id={`artifact-section-${section.key}`}
                title={section.relative ? t(`artifacts_group_${section.relative}`) : section.label}
              />
              <Items entries={section.items} />
            </section>
          ))}
        </div>
      );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <PageHeader title={t('artifacts_page_title')} />
      <main className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[1080px] flex-col gap-10 px-6 pb-16 pt-4">
          <header className="flex flex-col gap-5">
            <div className="space-y-1">
              <h1 className="text-3xl font-semibold tracking-tight text-foreground">{t('artifacts_page_title')}</h1>
              <p className="text-sm text-muted-foreground">{t('artifacts_tagline')}</p>
            </div>
            <ArtifactsToolbar
              scope={scope}
              onScopeChange={(next) => {
                setScope(next);
                setFilter('all');
              }}
              filter={filter}
              onFilterChange={setFilter}
              counts={query.isLoading || query.isError ? undefined : counts}
              search={search}
              onSearchChange={setSearch}
              sorts={scope === 'mine' ? LIBRARY_SORTS : PUBLIC_SORTS}
              sort={sort}
              onSortChange={setSort}
              view={view}
              onViewChange={setView}
            />
          </header>

          {scope === 'mine' && (
            artifactChats ? (
              <CreateArtifactStrip onCreate={(category) => startArtifactChat(navigate, { mode: 'create', category })} />
            ) : (
              <ArtifactChatsUnavailableNote />
            )
          )}

          <section aria-label={t(scope === 'mine' ? 'artifacts_scope_mine' : 'artifacts_public_title')}>{content}</section>
        </div>
      </main>

      {deletion.dialog}
    </div>
  );
}


function MenuTrigger({ overlay }: { overlay: boolean }) {
  const { t } = useTranslation('chat');
  return (
    <DropdownMenuTrigger
      render={
        overlay ? (
          <Button
            variant="outline"
            size="icon-xs"
            className="bg-background/90 shadow-elevation-1 backdrop-blur-sm"
            aria-label={t('artifact_more')}
          >
            <EllipsisIcon size="1em" />
          </Button>
        ) : (
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground hover:text-foreground"
            aria-label={t('artifact_more')}
          >
            <EllipsisVerticalIcon size="1em" />
          </Button>
        )
      }
    />
  );
}

function MineMenu({
  item,
  projectListed,
  overlay,
  onFork,
  onDelete,
}: {
  item: ArtifactLibraryItem;
  projectListed: boolean;
  overlay: boolean;
  /** Absent where artifact chats can't start (`useArtifactChatsAvailable`). */
  onFork?: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation('chat');
  const navigate = useNavigate();
  const chat =
    projectListed && item.workspace_id && item.chat_id
      ? { workspaceId: item.workspace_id, chatId: item.chat_id, artifactId: item.artifact_id }
      : null;
  const link = item.share?.url;
  return (
    <DropdownMenu>
      <MenuTrigger overlay={overlay} />
      <DropdownMenuContent align="end" className="w-48">
        {item.exists && onFork && (
          <DropdownMenuItem onClick={onFork}>
            <GitForkIcon className="mr-2 size-3.5" />
            {t('artifact_fork_and_edit')}
          </DropdownMenuItem>
        )}
        {chat && (
          <DropdownMenuItem onClick={() => openArtifactInChat(navigate, chat)}>
            <MessageSquareIcon className="mr-2 size-3.5" />
            {t('artifact_open_in_chat')}
          </DropdownMenuItem>
        )}
        {link && (
          <DropdownMenuItem
            onClick={() => void copyText(link).then((copied) => copied && notify.success(t('artifact_link_copied')))}
          >
            <LinkIcon className="mr-2 size-3.5" />
            {t('artifact_copy_link')}
          </DropdownMenuItem>
        )}
        {(chat || link) && <DropdownMenuSeparator />}
        <DropdownMenuItem variant="destructive" onClick={onDelete}>
          <Trash2Icon className="mr-2 size-3.5" />
          {t('artifact_delete')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function PublicMenu({
  url,
  overlay,
  onFork,
  onCopy,
}: {
  url: string;
  overlay: boolean;
  /** Absent where artifact chats can't start (`useArtifactChatsAvailable`). */
  onFork?: () => void;
  onCopy: () => void;
}) {
  const { t } = useTranslation('chat');
  return (
    <DropdownMenu>
      <MenuTrigger overlay={overlay} />
      <DropdownMenuContent align="end" className="w-52">
        {onFork && (
          <DropdownMenuItem onClick={onFork}>
            <GitForkIcon className="mr-2 size-3.5" />
            {t('artifact_fork_and_edit')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={onCopy}>
          <CopyIcon className="mr-2 size-3.5" />
          {t('artifact_make_copy')}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={() => void getElectronAPI().openExternalUrl(url)}>
          <ExternalLinkIcon className="mr-2 size-3.5" />
          {t('artifact_open_on_web')}
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => void copyText(url).then((copied) => copied && notify.success(t('artifact_link_copied')))}
        >
          <LinkIcon className="mr-2 size-3.5" />
          {t('artifact_copy_link')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function Owner({ item }: { item: PublicArtifact }) {
  const { t } = useTranslation('chat');
  const name = item.is_owner ? null : item.owner_name;
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 align-middle">
      {name && (
        <Avatar className="size-4">
          <AvatarFallback className="text-2xs font-semibold">{initials(name)}</AvatarFallback>
        </Avatar>
      )}
      <span className="truncate">
        {item.is_owner ? t('artifact_shared_by_you') : name ? t('artifact_shared_by', { name }) : null}
      </span>
    </span>
  );
}

function LibrarySkeleton({ view }: { view: LibraryView }) {
  if (view === 'list') {
    return (
      <div className="space-y-2 rounded-xl border bg-background p-3" aria-hidden>
        {Array.from({ length: 6 }, (_, index) => (
          <Skeleton key={index} className="h-10" />
        ))}
      </div>
    );
  }
  return (
    <div className={ARTIFACT_GRID} aria-hidden>
      {Array.from({ length: 8 }, (_, index) => (
        <div key={index} className="rounded-xl border bg-card p-1.5">
          <Skeleton className="aspect-16/10 rounded-lg" />
          <div className="flex items-center gap-2.5 px-1 pb-0.5 pt-2.5">
            <Skeleton className="size-9 shrink-0 rounded-lg" />
            <div className="flex-1 space-y-1.5">
              <Skeleton className="h-3.5 w-3/4" />
              <Skeleton className="h-3 w-1/2" />
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
