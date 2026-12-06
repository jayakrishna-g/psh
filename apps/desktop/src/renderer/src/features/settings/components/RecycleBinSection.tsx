import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type ComponentType, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  FolderIcon,
  LoaderCircleIcon,
  MessageSquareIcon,
  RotateCcwIcon,
  Trash2Icon,
} from 'lucide-react';
import {
  listArchivedChats,
  purgeArchivedChats,
  purgeChat,
  restoreChat,
} from 'cairnly-runtime-bindings/api';
import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import { messageFromElectronError } from '@/lib/localize-electron-error';
import { queryKeys } from '@/lib/query-keys';
import { getElectronAPI } from '@/lib/rpc';
import { Button } from '@/ui/button';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { SettingsSection } from './settings-layout';
import { settle } from '@/lib/settle';

/** Archived chats listed at first, and added per "Show more". */
const CHAT_PAGE = 50;

type ArchivedChat = Awaited<ReturnType<typeof listArchivedChats>>[number];

/** A short "when": the time today, the day this year, the full date before. */
function binDate(iso: string | null | undefined, locale: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  }
  return date.toLocaleDateString(locale, date.getFullYear() === now.getFullYear()
    ? { month: 'short', day: 'numeric' }
    : { year: 'numeric', month: 'short', day: 'numeric' });
}

/**
 * Settings → Recycle bin: archived chats and deleted projects, each kept until
 * it is restored or deleted for good. The chats are the local runtime's, kept
 * to the projects the app lists or holds here; the projects are the desktop's
 * own records of what was deleted, and the runtime still has their chats.
 */
export function RecycleBinSection({ runtimeUrl }: { runtimeUrl: string | null }) {
  const { t, i18n } = useTranslation(['settings', 'chat']);
  const { t: te } = useTranslation('errors');
  const queryClient = useQueryClient();
  const { confirm, confirmDialog } = useConfirmDialog();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limit, setLimit] = useState(CHAT_PAGE);

  const { data: workspaces = [] } = useWorkspaces();
  const projectsQuery = useQuery({
    queryKey: queryKeys.recycleBinProjects(),
    queryFn: () => getElectronAPI().listRemovedLocalWorkspaces(),
  });
  const projects = useMemo(() => projectsQuery.data ?? [], [projectsQuery.data]);
  const removedProjects = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);
  const labels = useMemo(
    () => new Map([...workspaces, ...projects].map((workspace) => [workspace.id, workspace.label])),
    [projects, workspaces],
  );
  // A project's archived chats belong here whether it is listed or deleted.
  const workspaceIds = useMemo(() => [...labels.keys()].sort(), [labels]);

  const chatsQuery = useQuery({
    queryKey: queryKeys.recycleBinChats(runtimeUrl, workspaceIds, limit),
    queryFn: () => listArchivedChats(runtimeUrl!, { workspaceIds, limit }),
    enabled: Boolean(runtimeUrl) && projectsQuery.isSuccess,
    placeholderData: keepPreviousData,
  });
  const chats = chatsQuery.data ?? [];
  const moreChats = chats.length >= limit;
  const empty = chats.length === 0 && projects.length === 0;

  const run = async (key: string, action: () => Promise<unknown>) => {
    setBusy(key);
    setError(null);
    const settled = await settle(async () => {
      await action();
    });
    if (!settled.ok) {
      const cause = settled.error;
      setError(messageFromElectronError(cause, t('recycle_bin_failed'), te));
    }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.recycleBin() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaceChatsAll() }),
    ]);
    setBusy(null);
  };

  const chatTitle = (chat: ArchivedChat) => chat.title || t('chat:new_chat_title');

  const restoreArchivedChat = (chat: ArchivedChat, workspaceId: string) => run(`chat:${chat.chat_id}`, async () => {
    // A chat whose project was deleted comes back with its project.
    if (removedProjects.has(workspaceId)) {
      await getElectronAPI().restoreRemovedLocalWorkspace(workspaceId);
    }
    await restoreChat(runtimeUrl!, workspaceId, chat.chat_id);
  });

  const deleteArchivedChat = async (chat: ArchivedChat, workspaceId: string) => {
    const confirmed = await confirm({
      title: t('recycle_bin_delete_chat_title'),
      description: t('recycle_bin_delete_chat_desc', { title: chatTitle(chat) }),
      confirmLabel: t('recycle_bin_delete'),
      variant: 'destructive',
    });
    if (confirmed) await run(`chat:${chat.chat_id}`, () => purgeChat(runtimeUrl!, workspaceId, chat.chat_id));
  };

  const restoreProject = (workspaceId: string) => run(
    `project:${workspaceId}`,
    () => getElectronAPI().restoreRemovedLocalWorkspace(workspaceId),
  );

  const deleteProject = async (workspaceId: string, name: string) => {
    const confirmed = await confirm({
      title: t('recycle_bin_delete_project_title'),
      description: t('recycle_bin_delete_project_desc', { name }),
      confirmLabel: t('recycle_bin_delete'),
      variant: 'destructive',
    });
    if (confirmed) {
      await run(`project:${workspaceId}`, () => getElectronAPI().purgeRemovedLocalWorkspace(workspaceId));
    }
  };

  const emptyBin = async () => {
    const confirmed = await confirm({
      title: t('recycle_bin_empty_title'),
      description: t('recycle_bin_empty_desc'),
      confirmLabel: t('recycle_bin_empty'),
      variant: 'destructive',
    });
    if (!confirmed) return;
    await run('empty', async () => {
      await purgeArchivedChats(runtimeUrl!, { workspaceIds });
      for (const project of projects) {
        await getElectronAPI().purgeRemovedLocalWorkspace(project.id);
      }
    });
  };

  const locale = i18n.language;
  return (
    <div className="flex flex-col gap-8" data-recycle-bin>
      {error && <p className="text-xs text-destructive" role="alert">{error}</p>}

      <RecycleBinGroup
        searchId="recycle-bin-chats"
        description={t('recycle_bin_desc')}
        action={!empty && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-destructive hover:text-destructive"
            disabled={busy !== null || !runtimeUrl}
            onClick={() => void emptyBin()}
          >
            <Trash2Icon data-icon="inline-start" aria-hidden />
            {t('recycle_bin_empty')}
          </Button>
        )}
        title={t('recycle_bin_chats')}
        count={chats.length}
        more={moreChats}
        placeholder={runtimeUrl ? t('recycle_bin_no_chats') : t('recycle_bin_runtime_unavailable')}
      >
        {chats.map((chat) => {
          const workspaceId = chat.workspace_id;
          if (!workspaceId) return null;
          const removedProject = removedProjects.get(workspaceId);
          const project = labels.get(workspaceId) ?? '';
          return (
            <RecycleBinRow
              key={`${workspaceId}:${chat.chat_id}`}
              icon={MessageSquareIcon}
              title={chatTitle(chat)}
              detail={[
                removedProject ? t('recycle_bin_project_deleted', { name: project }) : project,
                t('recycle_bin_archived_on', { date: binDate(chat.updated_at, locale) }),
              ].filter(Boolean).join(' · ')}
              busy={busy === `chat:${chat.chat_id}`}
              disabled={busy !== null}
              restoreDisabled={removedProject !== undefined && !removedProject.folder_exists}
              restoreLabel={t('recycle_bin_restore')}
              deleteLabel={t('recycle_bin_delete')}
              onRestore={() => void restoreArchivedChat(chat, workspaceId)}
              onDelete={() => void deleteArchivedChat(chat, workspaceId)}
            />
          );
        })}
        {moreChats && (
          <li>
            <button
              type="button"
              className="flex h-8 w-full items-center justify-center gap-1.5 text-xs text-muted-foreground hover:bg-hover hover:text-foreground disabled:opacity-50"
              disabled={chatsQuery.isFetching}
              onClick={() => setLimit((count) => count + CHAT_PAGE)}
            >
              {chatsQuery.isFetching && <LoaderCircleIcon className="h-3 w-3 animate-spin" />}
              {t('recycle_bin_show_more')}
            </button>
          </li>
        )}
      </RecycleBinGroup>

      <RecycleBinGroup
        searchId="recycle-bin-projects"
        title={t('recycle_bin_projects')}
        count={projects.length}
        placeholder={t('recycle_bin_no_projects')}
      >
        {projects.map((project) => (
          <RecycleBinRow
            key={project.id}
            icon={FolderIcon}
            title={project.label}
            detail={[project.workspace_root, t('recycle_bin_deleted_on', { date: binDate(project.removed_at, locale) })].join(' · ')}
            note={project.folder_exists ? undefined : t('recycle_bin_folder_missing')}
            busy={busy === `project:${project.id}`}
            disabled={busy !== null || !runtimeUrl}
            restoreDisabled={!project.folder_exists}
            restoreLabel={t('recycle_bin_restore')}
            deleteLabel={t('recycle_bin_delete')}
            onRestore={() => void restoreProject(project.id)}
            onDelete={() => void deleteProject(project.id, project.label)}
          />
        ))}
      </RecycleBinGroup>

      {confirmDialog}
    </div>
  );
}

function RecycleBinGroup({
  title,
  description,
  action,
  searchId,
  count,
  more = false,
  placeholder,
  children,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  searchId: string;
  count: number;
  more?: boolean;
  placeholder: string;
  children: ReactNode;
}) {
  return (
    <SettingsSection
      searchId={searchId}
      title={count > 0 ? `${title} · ${count}${more ? '+' : ''}` : title}
      description={description}
      headerAction={action}
    >
      {count === 0 ? (
        <p className="px-3 py-6 text-center text-xs text-muted-foreground sm:px-4">
          {placeholder}
        </p>
      ) : (
        <ul className="divide-y divide-border/50">{children}</ul>
      )}
    </SettingsSection>
  );
}

function RecycleBinRow({
  icon: Icon,
  title,
  detail,
  note,
  busy,
  disabled,
  restoreDisabled,
  restoreLabel,
  deleteLabel,
  onRestore,
  onDelete,
}: {
  icon: ComponentType<{ className?: string }>;
  title: string;
  detail: string;
  /** A short status beside the actions, such as a missing folder. */
  note?: string;
  busy: boolean;
  disabled: boolean;
  restoreDisabled: boolean;
  restoreLabel: string;
  deleteLabel: string;
  onRestore: () => void;
  onDelete: () => void;
}) {
  return (
    <li className="flex items-center gap-3 px-3 py-2.5 sm:px-4" data-recycle-bin-row>
      <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm">{title}</div>
        <div className="truncate text-xs text-muted-foreground" title={detail}>{detail}</div>
      </div>
      {note && <span className="shrink-0 text-xs text-destructive">{note}</span>}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 shrink-0 text-xs"
        disabled={disabled || restoreDisabled}
        onClick={onRestore}
      >
        {busy
          ? <LoaderCircleIcon className="mr-1 h-3 w-3 animate-spin" />
          : <RotateCcwIcon className="mr-1 h-3 w-3" />}
        {restoreLabel}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-7 w-7 shrink-0 text-muted-foreground hover:text-destructive"
        disabled={disabled}
        onClick={onDelete}
        title={deleteLabel}
        aria-label={deleteLabel}
      >
        <Trash2Icon className="h-3.5 w-3.5" />
      </Button>
    </li>
  );
}
