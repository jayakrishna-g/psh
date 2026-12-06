import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  useQueries,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import {
  CircleAlertIcon,
  CodeIcon,
  EyeIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
} from 'lucide-react';
import { VscVscode } from 'react-icons/vsc';
import { Button } from '@/ui/button';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/ui/breadcrumb';
import { Separator } from '@/ui/separator';
import { Skeleton } from '@/ui/skeleton';
import { queryKeys } from '@/lib/query-keys';
import { isWorkspaceFilesUnavailable } from '@shared/filesystem-errors';
import { getElectronAPI } from '@/lib/rpc';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import { workspaceDirectoryQueryOptions, workspaceTreeQueryKey } from '../lib/workspace-files-queries';
import { workspaceDirectoryExists } from '../lib/workspace-directory-listings';
import { useWorkspaceFilesLive } from '@/features/files/hooks/use-workspace-files-live';
import { useWorkspaces } from '@/features/workspace/hooks/use-workspaces';
import { cn } from '@/lib/utils';
import type {
  EditorId,
  LaunchTarget,
  RemoteWorkspaceWithStatus,
  WorkspaceFileEntry,
  WorkspaceFileLaunchTarget,
  WorkspaceFileListResult,
  WorkspaceFilePreviewResult,
} from '@/lib/rpc';
import { useGitResource } from '@/features/git/hooks/use-git-resource';
import { notificationCopy } from '@/features/notifications/notification-copy';
import { notify } from '@/features/notifications/notification-toast';
import { gitFileStatus, workspaceGitFilesByPath } from '@/features/files/lib/git-status';
import {
  TreeSurface,
  normalizeTreePath,
  type TreeContextMenuEntry,
  type TreeSurfaceItem,
} from './TreeSurface';
import { acquireEditorDocument, type EditorDocument } from '../lib/editor-document';
import { CodeFileViewer, type CodeFileLineSelection } from './CodeFileViewer';
import { FileContentViewer } from './FileContentViewer';
import { attachImagesToComposer } from '@/chat-dock/dock-actions';
import {
  AnnotationAction,
  AnnotationHighlightMarker,
  AnnotationInlineComposer,
  AnnotationTextSelection,
  type RetainedAnnotation,
} from '@/features/chat/components/annotation-composer-popover';
import { sha256Text } from '@/features/chat/annotations/annotation-utils';
import { AnnotationIcon } from '@/features/chat/annotations/annotation-icon';
import {
  applyAnnotationLifecycleEvent,
  retainAnnotationReference,
  subscribeAnnotationLifecycle,
} from '@/features/chat/annotations/annotation-lifecycle';
import { buildCairnlyFileDocumentUrl, buildCairnlyFileUrl } from '@shared/cairnly-file-url';
import {
  FileSaveCoordinator,
  type FileSaveController,
  type FileSaveState,
} from '../lib/file-save-coordinator';
import { settle } from '@/lib/settle';

type WorkspaceFilesPanelProps = {
  workspaceId: string;
  active?: boolean;
  /** Opens a path in the owning workbench. */
  onOpenFile?: (path: string, location?: { line: number; column?: number }) => void;
};

type FileLocation = { line?: number; column?: number; requestId: string };

type WorkspaceFilePanelProps = {
  location?: FileLocation;
  workspaceId: string;
  /** Owning pane, used to attach captured media to its chat composer. */
  paneId?: string;
  path: string;
  onSaveStateChange?: (state: FileSaveState) => void;
  closePromptOpen?: boolean;
  onCancelClose?: () => void;
  onConfirmClose?: () => void;
};

type SSHConnectionLogPanelProps = {
  hostId: string;
  path: string;
};

type WorkspaceTreeItem = TreeSurfaceItem & {
  changed: boolean;
};

function isLaunchTarget(target: WorkspaceFileLaunchTarget): target is LaunchTarget {
  return target.kind === 'local' || target.kind === 'ssh';
}

async function pickEditor(target: WorkspaceFileLaunchTarget): Promise<EditorId | null> {
  const installed = await getElectronAPI().detectEditors();
  const order: EditorId[] = target.kind === 'ssh'
    ? ['vscode', 'cursor', 'zed']
    : ['vscode', 'cursor', 'zed', 'sublime'];
  return order.find((id) => installed[id]) ?? null;
}

function workspaceFolderFromRoot(root: string | null | undefined): string | null {
  if (!root) return null;
  const normalized = root.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.split('/').filter(Boolean).at(-1) ?? root;
}

function useWorkspaceFolderName(workspaceId: string): string {
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const { data: localWorkspaces = [] } = useWorkspaces();
  const { data: remoteWorkspaces = [] } = useQuery<RemoteWorkspaceWithStatus[]>({
    queryKey: queryKeys.remoteWorkspaces(),
    queryFn: () => getElectronAPI().listRemoteWorkspaces(),
    staleTime: 60_000,
  });

  return useMemo(() => {
    const local = localWorkspaces.find((workspace) => workspace.id === workspaceId);
    const remote = remoteWorkspaces.find((workspace) => workspace.id === workspaceId);
    return workspaceFolderFromRoot(local?.workspace_root ?? remote?.remoteRoot)
      ?? local?.label
      ?? remote?.label
      ?? workspaceId;
  }, [localWorkspaces, remoteWorkspaces, workspaceId]);
}

const FileBreadcrumbs = memo(function FileBreadcrumbs({
  path,
  workspaceFolderName,
}: {
  path: string;
  workspaceFolderName: string;
}) {
  const { t } = useTranslation('chat');
  const parts = useMemo(
    () => path ? normalizeTreePath(path).split('/').filter(Boolean) : [],
    [path],
  );
  const fullPath = [workspaceFolderName, ...parts].join('/');

  return (
    <Breadcrumb
      className="min-w-0 flex-1 overflow-hidden"
      aria-label={t('file_breadcrumbs')}
      title={fullPath}
      data-file-breadcrumbs
    >
      <BreadcrumbList className="min-w-0 flex-nowrap gap-0 text-xs sm:gap-0">
        <BreadcrumbItem className="min-w-0 gap-0">
          {parts.length === 0 ? (
            <BreadcrumbPage className="max-w-48 truncate font-medium" title={workspaceFolderName}>
              {workspaceFolderName}
            </BreadcrumbPage>
          ) : (
            <span className="max-w-40 truncate" title={workspaceFolderName}>
              {workspaceFolderName}
            </span>
          )}
        </BreadcrumbItem>
        {parts.map((part, index) => {
          const isFile = index === parts.length - 1;
          const segmentPath = parts.slice(0, index + 1).join('/');
          return (
            <Fragment key={segmentPath}>
              <BreadcrumbSeparator className="mx-0.5 shrink-0" />
              <BreadcrumbItem className="min-w-0 gap-0">
                {isFile ? (
                  <BreadcrumbPage className="max-w-56 truncate font-medium" title={segmentPath}>
                    {part}
                  </BreadcrumbPage>
                ) : (
                  <span className="max-w-40 truncate" title={segmentPath}>{part}</span>
                )}
              </BreadcrumbItem>
            </Fragment>
          );
        })}
      </BreadcrumbList>
    </Breadcrumb>
  );
});

const FileSaveStatus = memo(function FileSaveStatus({
  coordinator,
  onReload,
}: {
  coordinator: FileSaveController;
  onReload: () => void;
}) {
  const { t } = useTranslation('chat');
  const state = useSyncExternalStore(
    coordinator.subscribe,
    coordinator.getState,
    coordinator.getState,
  );

  return (
    <div className="flex shrink-0 items-center justify-end gap-1 text-xs" aria-live="polite">
      {state.status === 'saving' && (
        <span className="flex items-center gap-1 text-muted-foreground" role="status">
          <LoaderCircleIcon className="size-3 animate-spin" aria-hidden />
          <span className="sr-only">{t('file_saving')}</span>
        </span>
      )}
      {state.status === 'conflict' && (
        <>
          <span className="flex items-center gap-1 text-warning">
            <CircleAlertIcon className="size-3" aria-hidden />
            {t('file_save_conflict')}
          </span>
          <Button variant="ghost" size="sm" onClick={onReload}>
            {t('reload_file')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void coordinator.overwriteConflict()}
          >
            {t('overwrite_file')}
          </Button>
        </>
      )}
      {state.status === 'error' && (
        <>
          <span className="flex max-w-40 items-center gap-1 truncate text-destructive" title={state.error}>
            <CircleAlertIcon className="size-3 shrink-0" aria-hidden />
            {t('file_save_failed')}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void coordinator.retry()}
          >
            {t('retry_save')}
          </Button>
        </>
      )}
    </div>
  );
});

function UnsavedChangesPrompt({
  coordinator,
  path,
  onCancel,
  onClose,
}: {
  coordinator: FileSaveController;
  path: string;
  onCancel: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('chat');
  const titleId = useId();
  const descriptionId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const state = useSyncExternalStore(
    coordinator.subscribe,
    coordinator.getState,
    coordinator.getState,
  );

  useEffect(() => {
    cancelButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (state.status === 'saved') onClose();
  }, [onClose, state.status]);

  const saveAndClose = useCallback(async () => {
    if (state.status === 'conflict') await coordinator.overwriteConflict();
    else if (state.status === 'error') await coordinator.retry();
    else await coordinator.flush();
  }, [coordinator, state.status]);

  const discardUnsavedChanges = useCallback(() => {
    coordinator.abandon();
    onClose();
  }, [coordinator, onClose]);

  const isSaving = state.status === 'saving';
  const saveIssue = state.status === 'conflict'
    ? t('file_save_conflict')
    : state.status === 'error'
      ? t('file_save_failed')
      : null;

  return (
    <div
      className="absolute inset-0 flex items-center justify-center bg-background/80 p-4 backdrop-blur-[1px]"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          onCancel();
        }
      }}
    >
      <Alert
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="max-h-full max-w-sm overflow-y-auto shadow-lg"
      >
        <CircleAlertIcon size="1em" aria-hidden />
        <AlertTitle id={titleId}>{t('file_changes_not_saved')}</AlertTitle>
        <AlertDescription id={descriptionId} className="flex flex-col gap-3">
          <p>{t('file_changes_not_saved_description', { path })}</p>
          {saveIssue && <p className="text-destructive">{saveIssue}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={isSaving}
              onClick={discardUnsavedChanges}
            >
              {t('dont_save')}
            </Button>
            <Button
              ref={cancelButtonRef}
              type="button"
              variant="outline"
              size="sm"
              onClick={onCancel}
            >
              {t('cancel')}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={isSaving}
              onClick={() => void saveAndClose()}
            >
              {isSaving ? t('file_saving') : t('save_file')}
            </Button>
          </div>
        </AlertDescription>
      </Alert>
    </div>
  );
}

export const WorkspaceFilesPanel = memo(function WorkspaceFilesPanel({
  workspaceId,
  active = true,
  onOpenFile,
}: WorkspaceFilesPanelProps) {
  const { t } = useTranslation('chat');
  const queryClient = useQueryClient();
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const scope = useMemo(() => ({ kind: 'workspace' as const, workspaceId }), [workspaceId]);
  const { data: gitStatus = null } = useGitResource(workspaceId, 'status');
  // Only local projects have a folder this computer's file manager can show.
  const { data: localWorkspaces = [] } = useWorkspaces();
  const canReveal = localWorkspaces.some((workspace) => workspace.id === workspaceId);
  const [requestedDirectories, setRequestedDirectories] = useState<string[]>([]);

  useEffect(() => {
    setRequestedDirectories([]);
  }, [workspaceId]);

  const visible = useConversationVisible() && active;
  useWorkspaceFilesLive(workspaceId, runtimeUrl, visible);
  const rootQuery = useQuery(workspaceDirectoryQueryOptions(workspaceId, runtimeUrl, '', visible));

  const combineDirectoryListings = useCallback(
    (results: UseQueryResult<WorkspaceFileListResult>[]) => ({
      data: results.map((result) => result.data),
      error: results.find((result) => result.error)?.error ?? null,
      isFetching: results.some((result) => result.isFetching),
    }),
    [],
  );
  const directoryListings = useQueries({
    queries: requestedDirectories.map((path) =>
      workspaceDirectoryQueryOptions(workspaceId, runtimeUrl, path, visible)),
    combine: combineDirectoryListings,
  });

  const currentListings = useMemo(() => {
    const listings = [rootQuery.data, ...directoryListings.data];
    return listings.filter((listing) => listing && (
      listing.path === '' || workspaceDirectoryExists(listing.path, listings)
    ));
  }, [rootQuery.data, directoryListings.data]);

  useEffect(() => {
    setRequestedDirectories((current) => {
      const next = current.filter((path) => workspaceDirectoryExists(path, currentListings));
      return next.length === current.length ? current : next;
    });
  }, [currentListings]);

  const gitFilesByPath = useMemo(
    () => workspaceGitFilesByPath(gitStatus?.files ?? []),
    [gitStatus],
  );

  const items = useMemo<WorkspaceTreeItem[]>(() => {
    const entriesByPath = new Map<string, WorkspaceFileEntry>();
    for (const result of currentListings) {
      for (const entry of result?.entries ?? []) entriesByPath.set(entry.path, entry);
    }
    return Array.from(entriesByPath.values()).map((entry) => {
      const gitFile = entry.kind === 'file' ? gitFilesByPath.get(entry.path) : undefined;
      const muted = Boolean(entry.gitIgnored || entry.gitMetadata);
      return {
        path: entry.path,
        kind: entry.kind,
        disabled: entry.kind === 'directory',
        changed: !muted && Boolean(gitFile),
        status: muted ? 'ignored' as const : gitFile ? gitFileStatus(gitFile) : undefined,
        decoration: !muted && gitFile ? { text: 'G', title: t('git_change') } : null,
      };
    });
  }, [currentListings, gitFilesByPath, t]);

  const requestDirectory = useCallback((item: WorkspaceTreeItem) => {
    if (item.kind !== 'directory') return;
    const path = normalizeTreePath(item.path);
    setRequestedDirectories((current) => (
      current.includes(path) ? current : [...current, path]
    ));
  }, []);

  const resolvePath = useCallback(async (path: string) => {
    return getElectronAPI().fsResolvePath({ scope, path });
  }, [scope]);

  const openInEditor = useCallback(async (path: string) => {
    const settled = await settle(async () => {
      const resolved = await resolvePath(path);
      const editor = await pickEditor(resolved.target);
      if (!editor) {
        notify.danger(notificationCopy.files.noSupportedEditor);
        return;
      }
      if (!isLaunchTarget(resolved.target)) return;
      const result = await getElectronAPI().launchEditor(editor, resolved.target);
      if (!result.ok) notify.danger(result.error ?? notificationCopy.files.couldNotOpenEditor);
    });
    if (!settled.ok) {
      const error = settled.error;
      notify.danger(error instanceof Error ? error.message : String(error));
    }
  }, [resolvePath]);

  const revealPath = useCallback(async (path: string) => {
    const settled = await settle(async () => {
      const resolved = await resolvePath(path);
      if (!resolved.canReveal || resolved.target.kind !== 'local') {
        notify.info(notificationCopy.files.revealLocalOnly);
        return;
      }
      const result = await getElectronAPI().revealPath(resolved.target.path);
      if (!result.ok) notify.danger(result.error ?? notificationCopy.files.couldNotRevealPath);
    });
    if (!settled.ok) {
      const error = settled.error;
      notify.danger(error instanceof Error ? error.message : String(error));
    }
  }, [resolvePath]);

  const selectFile = useCallback((path: string, location?: { line: number; column?: number }) => {
    onOpenFile?.(normalizeTreePath(path), location);
  }, [onOpenFile]);

  const listingError = rootQuery.error ?? directoryListings.error;
  const loading = rootQuery.isFetching || directoryListings.isFetching;
  const retryFiles = () => queryClient.invalidateQueries({
    queryKey: workspaceTreeQueryKey(workspaceId, '').slice(0, 2),
  });

  return (
    <div className="flex h-full min-h-0 flex-col">
      {(!runtimeUrl || listingError) && (
        <div role="status" className="flex shrink-0 items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1">
            {!runtimeUrl ? t('files_waiting_for_connection')
              : isWorkspaceFilesUnavailable(listingError) ? t('files_connection_unavailable')
                : t('could_not_load_files')}
          </span>
          {runtimeUrl && (
            <Button variant="ghost" size="sm" disabled={loading} onClick={() => void retryFiles()}>
              <RefreshCwIcon className={cn('size-3', loading && 'animate-spin')} />
              {t('retry')}
            </Button>
          )}
        </div>
      )}
      <div className="min-h-0 flex-1">
        {rootQuery.isLoading ? (
          <div className="flex flex-col gap-2 p-3">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-4 w-44" />
            <Skeleton className="h-4 w-28" />
          </div>
        ) : !rootQuery.data && (!runtimeUrl || rootQuery.error) ? null : (
          <TreeSurface
            dragWorkspaceId={workspaceId}
            items={items}
            emptyLabel={t('no_files_found')}
            initialExpansion="closed"
            onExpandDirectory={requestDirectory}
            onSelect={(item) => selectFile(item.path)}
            renderContextMenu={({ item }) => {
              const entries: TreeContextMenuEntry[] = [];
              if (item.kind !== 'directory') {
                entries.push({
                  type: 'item',
                  id: 'preview-file',
                  label: t('preview_file'),
                  onSelect: () => selectFile(item.path),
                });
              }
              entries.push(
                {
                  type: 'item',
                  id: 'open-in-editor',
                  label: t('open_in_editor'),
                  onSelect: () => void openInEditor(item.path),
                },
                ...(canReveal ? [{
                  type: 'item' as const,
                  id: 'reveal-path',
                  label: t('reveal'),
                  onSelect: () => void revealPath(item.path),
                }] : []),
                {
                  type: 'item',
                  id: 'copy-relative-path',
                  label: t('copy_relative_path'),
                  onSelect: () => void navigator.clipboard?.writeText(item.path),
                },
              );
              return entries;
            }}
          />
        )}
      </div>
    </div>
  );
});

/** A file-only surface. ConversationMiniDock supplies the shared explorer beside it. */
export const WorkspaceFilePanel = memo(function WorkspaceFilePanel({
  location,
  workspaceId,
  paneId,
  path,
  onSaveStateChange,
  closePromptOpen = false,
  onCancelClose,
  onConfirmClose,
}: WorkspaceFilePanelProps) {
  const workspaceFolderName = useWorkspaceFolderName(workspaceId);
  const scope = useMemo(() => ({ kind: 'workspace' as const, workspaceId }), [workspaceId]);
  const previewQuery = useQuery({
    queryKey: queryKeys.workspaceFilePreview(workspaceId, path),
    queryFn: () => getElectronAPI().fsPreviewFile({ scope, path }),
    enabled: Boolean(path),
    staleTime: 5_000,
    gcTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const openInEditor = useCallback(async () => {
    const settled = await settle(async () => {
      const resolved = await getElectronAPI().fsResolvePath({ scope, path });
      const editor = await pickEditor(resolved.target);
      if (!editor) {
        notify.danger(notificationCopy.files.noSupportedEditor);
        return;
      }
      if (!isLaunchTarget(resolved.target)) return;
      const result = await getElectronAPI().launchEditor(editor, resolved.target);
      if (!result.ok) notify.danger(result.error ?? notificationCopy.files.couldNotOpenEditor);
    });
    if (!settled.ok) {
      const error = settled.error;
      notify.danger(error instanceof Error ? error.message : String(error));
    }
  }, [path, scope]);

  const attachImage = useCallback((file: File) => (
    paneId ? attachImagesToComposer(paneId, [file]) : false
  ), [paneId]);

  return (
    <FilePreview
      location={location}
      workspaceId={workspaceId}
      paneId={paneId}
      path={path}
      isLoading={previewQuery.isFetching}
      preview={previewQuery.data}
      error={previewQuery.error?.message}
      onRetry={() => void previewQuery.refetch()}
      onOpen={() => void openInEditor()}
      onAttachImage={paneId ? attachImage : undefined}
      onSaveStateChange={onSaveStateChange}
      workspaceFolderName={workspaceFolderName}
      closePromptOpen={closePromptOpen}
      onCancelClose={onCancelClose}
      onConfirmClose={onConfirmClose}
    />
  );
});

export const SSHConnectionLogPanel = memo(function SSHConnectionLogPanel({
  hostId,
  path,
}: SSHConnectionLogPanelProps) {
  const { t } = useTranslation('chat');
  const logQuery = useQuery({
    queryKey: queryKeys.remoteHostConnectionLog(hostId, path),
    queryFn: () => getElectronAPI().readRemoteHostConnectionLog(hostId),
    staleTime: 0,
    gcTime: 30_000,
    refetchOnMount: 'always',
    refetchOnWindowFocus: true,
  });
  const log = logQuery.data;
  const displayPath = log?.path ?? path;
  const fileName = displayPath.split(/[\\/]/).at(-1) ?? displayPath;
  const viewerKey = log
    ? `${log.path}:${log.modifiedAtMs}:${log.sizeBytes}`
    : displayPath;

  let body: ReactNode;
  if (logQuery.isLoading && !log) {
    body = (
      <div className="flex flex-col gap-2 p-4">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-4/5" />
      </div>
    );
  } else if (!log) {
    body = (
      <div className="p-4 text-xs text-muted-foreground">
        {logQuery.error instanceof Error ? logQuery.error.message : t('no_preview_available')}
      </div>
    );
  } else {
    body = (
      <>
        {log.truncated && (
          <div className="flex shrink-0 items-center gap-2 border-b border-border/50 px-3 py-2 text-xs text-muted-foreground">
            <CircleAlertIcon className="size-4 shrink-0" aria-hidden />
            <span>{t('connection_log_truncated')}</span>
          </div>
        )}
        <div className="flex min-h-0 flex-1 flex-col overflow-auto bg-background">
          <CodeFileViewer
            key={viewerKey}
            path={fileName}
            initialContent={log.content}
            wrap={true}
          />
        </div>
      </>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <div className="flex h-10 shrink-0 items-center gap-1 px-2">
        <FileBreadcrumbs path="" workspaceFolderName={fileName} />
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={() => void logQuery.refetch()}
          disabled={logQuery.isFetching}
          title={t('refresh_files')}
          aria-label={t('refresh_files')}
        >
          {logQuery.isFetching
            ? <LoaderCircleIcon size="1em" className="animate-spin" data-icon="inline-start" aria-hidden />
            : <RefreshCwIcon size="1em" data-icon="inline-start" aria-hidden />}
        </Button>

      </div>
      <Separator />

      <main className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background">{body}</main>
    </div>
  );
});

function FilePreview({
  location,
  workspaceId,
  paneId,
  path,
  preview,
  isLoading,
  error,
  onRetry,
  onOpen,
  onAttachImage,
  onSaveStateChange,
  workspaceFolderName,
  closePromptOpen,
  onCancelClose,
  onConfirmClose,
}: {
  location?: FileLocation;
  workspaceId: string;
  paneId?: string;
  path: string | null;
  preview: WorkspaceFilePreviewResult | undefined;
  isLoading: boolean;
  error?: string;
  onRetry?: () => void;
  onOpen?: () => void;
  /** Attach an image into this pane's chat composer; returns false if none. */
  onAttachImage?: (file: File) => boolean;
  onSaveStateChange?: (state: FileSaveState) => void;
  workspaceFolderName: string;
  closePromptOpen: boolean;
  onCancelClose?: () => void;
  onConfirmClose?: () => void;
}) {
  const { t } = useTranslation('chat');
  const queryClient = useQueryClient();
  // Markdown opens rendered; source editing remains available through the
  // toolbar toggle without attempting a lossy HTML-to-Markdown round trip.
  const [showSource, setShowSource] = useState(Boolean(location?.line));
  useEffect(() => { if (location?.line) setShowSource(true); }, [location]);
  const [saveCoordinator, setSaveCoordinator] = useState<FileSaveController | null>(null);
  const [editorSession, setEditorSession] = useState(0);
  const [textDocument, setTextDocument] = useState<EditorDocument | null>(null);
  const documentRef = useRef<EditorDocument | null>(null);
  const releaseDocumentRef = useRef<(() => void) | null>(null);
  const [fileLineSelection, setFileLineSelection] = useState<{
    start: number;
    end: number;
    quotedText: string;
    revision: string;
  } | null>(null);
  const [fileAnnotationHighlights, setFileAnnotationHighlights] = useState<Array<RetainedAnnotation & {
    start: number;
    end: number;
  }>>([]);
  const visibleFileAnnotationHighlights = useMemo(
    () => fileAnnotationHighlights.filter((annotation) => annotation.present),
    [fileAnnotationHighlights],
  );
  const fileSelectionGenerationRef = useRef(0);
  const coordinatorRef = useRef<FileSaveController | null>(null);
  const textCoordinatorRef = useRef<FileSaveCoordinator<string> | null>(null);
  const editorInitialContentRef = useRef<string | null>(null);
  const latestContentRef = useRef<string | null>(null);
  const previewRef = useRef(preview);
  previewRef.current = preview;
  if (preview?.content != null && editorInitialContentRef.current === null) {
    editorInitialContentRef.current = preview.content;
    latestContentRef.current = preview.content;
  }
  const kind = preview?.kind;
  const isMarkdown = kind === 'markdown';
  const supportsTextEditing = Boolean(
    path &&
    preview?.revision &&
    (kind === 'text' || isMarkdown),
  );
  const supportsSpreadsheetEditing = Boolean(path && kind === 'spreadsheet' && /\.xlsx$/i.test(path));
  const supportsEditing = supportsTextEditing || supportsSpreadsheetEditing;
  const canEdit = supportsTextEditing && (kind === 'text' || showSource);
  const editorInitialContent = editorInitialContentRef.current ?? preview?.content ?? '';
  const latestContent = textDocument?.getContent() ?? latestContentRef.current ?? preview?.content ?? '';
  // Bytes for media (and download/open) come from the streaming protocol.
  const fileUrl = path ? buildCairnlyFileUrl({ kind: 'workspace', workspaceId }, path) : null;
  const documentUrl = kind === 'html' && path
    ? buildCairnlyFileDocumentUrl(workspaceId, path)
    : null;

  useEffect(() => {
    fileSelectionGenerationRef.current += 1;
    setFileLineSelection(null);
    setFileAnnotationHighlights([]);
  }, [editorSession, path]);

  useEffect(() => subscribeAnnotationLifecycle((event) => {
    setFileAnnotationHighlights((current) => applyAnnotationLifecycleEvent(current, event));
  }), []);

  const handleFileLineSelection = useCallback((selection: CodeFileLineSelection | null) => {
    const generation = ++fileSelectionGenerationRef.current;
    if (!selection) {
      setFileLineSelection(null);
      return;
    }
    const start = Math.min(selection.start, selection.end);
    const end = Math.max(selection.start, selection.end);
    const content = documentRef.current?.getContent() ?? latestContentRef.current ?? previewRef.current?.content ?? '';
    const quotedText = content.split(/\r?\n/).slice(start - 1, end).join('\n');
    if (quotedText.length > 262_144) {
      setFileLineSelection(null);
      notify.danger(t('annotation_target_too_large'));
      return;
    }
    void sha256Text(content).then((digest) => {
      if (generation !== fileSelectionGenerationRef.current) return;
      setFileLineSelection({
        start,
        end,
        quotedText,
        revision: `sha256:${digest}`,
      });
    }).catch(() => {
      if (generation !== fileSelectionGenerationRef.current) return;
      setFileLineSelection(null);
      notify.danger(t('annotation_submit_failed'));
    });
  }, [t]);

  const ensureSaveCoordinator = useCallback((): FileSaveCoordinator | null => {
    if (textCoordinatorRef.current) return textCoordinatorRef.current;
    const current = previewRef.current;
    if (!path || !current?.revision) return null;
    const acquired = acquireEditorDocument(workspaceId, path, {
      initialRevision: current.revision,
      initialContent: current.content ?? '',
      persist: (content, expectedRevision) => getElectronAPI().fsWriteFile({
        scope: { kind: 'workspace', workspaceId },
        path,
        content,
        expectedRevision,
      }),
      onSaved: (result, content) => {
        if (path.split('/').at(-1) === '.gitignore' || path === '.git/info/exclude') {
          void queryClient.invalidateQueries({
            queryKey: workspaceTreeQueryKey(workspaceId, '').slice(0, 2),
          });
          void queryClient.invalidateQueries({
            queryKey: queryKeys.workspaceFileIndex(workspaceId, true).slice(0, 2),
          });
        }
        queryClient.setQueryData<WorkspaceFilePreviewResult>(
          queryKeys.workspaceFilePreview(workspaceId, path),
          (cached) => cached
            ? {
                ...cached,
                content,
                revision: result.revision,
                sizeBytes: result.sizeBytes,
              }
            : cached,
        );
      },
      onUnsavedDispose: () => {
        notify.danger(t('file_unsaved_after_close', { path }));
      },
    });
    const coordinator = acquired.document.coordinator;
    documentRef.current = acquired.document;
    releaseDocumentRef.current = acquired.release;
    setTextDocument(acquired.document);
    textCoordinatorRef.current = coordinator;
    coordinatorRef.current = coordinator;
    return coordinator;
  }, [path, queryClient, t, workspaceId]);

  useEffect(() => {
    if (!supportsTextEditing) return undefined;
    const coordinator = ensureSaveCoordinator();
    if (!coordinator) return undefined;
    setSaveCoordinator(coordinator);
    return () => {
      releaseDocumentRef.current?.();
      releaseDocumentRef.current = null;
      documentRef.current = null;
      if (textCoordinatorRef.current === coordinator) textCoordinatorRef.current = null;
      if (coordinatorRef.current === coordinator) coordinatorRef.current = null;
    };
  }, [ensureSaveCoordinator, supportsTextEditing]);

  useEffect(() => {
    if (!saveCoordinator || !onSaveStateChange) return undefined;
    const publishSaveState = () => onSaveStateChange(saveCoordinator.getState());
    publishSaveState();
    return saveCoordinator.subscribe(publishSaveState);
  }, [onSaveStateChange, saveCoordinator]);

  const handleEditorChange = useCallback((content: string) => {
    latestContentRef.current = content;
    const coordinator = ensureSaveCoordinator();
    coordinator?.change(content);
    // Publish in the same input event as the edit so a following Cmd/Ctrl+W
    // cannot observe a stale clean tab before React flushes passive effects.
    if (coordinator) onSaveStateChange?.(coordinator.getState());
  }, [ensureSaveCoordinator, onSaveStateChange]);

  const handleSave = useCallback(() => {
    void coordinatorRef.current?.flush();
  }, []);

  const handleSpreadsheetSaveControllerChange = useCallback((controller: FileSaveController | null) => {
    coordinatorRef.current = controller;
    setSaveCoordinator(controller);
  }, []);

  const toggleMarkdownSource = useCallback(() => {
    if (showSource) {
      // The source editor unmounts in rendered mode. Seed its next session with
      // The live document instead of the original disk preview.
      editorInitialContentRef.current = documentRef.current?.getContent() ?? latestContentRef.current
        ?? editorInitialContentRef.current
        ?? previewRef.current?.content
        ?? '';
    }
    setShowSource((value) => !value);
  }, [showSource]);

  const reloadFromDisk = useCallback(async () => {
    if (!path) return;
    if (supportsSpreadsheetEditing) {
      coordinatorRef.current?.abandon();
      coordinatorRef.current = null;
      setSaveCoordinator(null);
      setEditorSession((session) => session + 1);
      return;
    }
    const settled = await settle(async () => {
      const fresh = await getElectronAPI().fsPreviewFile({
        scope: { kind: 'workspace', workspaceId },
        path,
      });
      if (!fresh.revision || (fresh.kind !== 'text' && fresh.kind !== 'markdown')) {
        throw new Error(t('file_reload_unavailable'));
      }
      documentRef.current?.reset(fresh.revision, fresh.content ?? '');
      queryClient.setQueryData(
        queryKeys.workspaceFilePreview(workspaceId, path),
        fresh,
      );
      editorInitialContentRef.current = fresh.content ?? '';
      latestContentRef.current = fresh.content ?? '';
      setEditorSession((session) => session + 1);
    });
    if (!settled.ok) {
      const error = settled.error;
      notify.danger(error instanceof Error ? error.message : String(error));
    }
  }, [path, queryClient, supportsSpreadsheetEditing, t, workspaceId]);

  const body = (
    <FileContentViewer
      workspaceId={workspaceId}
      path={path}
      preview={preview}
      document={textDocument ?? undefined}
      location={location}
      error={error}
      onRetry={onRetry}
      isLoading={isLoading}
      fileUrl={fileUrl}
      documentUrl={documentUrl}
      textContent={isMarkdown && !showSource ? latestContent : editorInitialContent}
      showMarkdownSource={showSource}
      editorSession={editorSession}
      onTextChange={canEdit ? handleEditorChange : undefined}
      onTextSave={canEdit ? handleSave : undefined}
      onLineSelectionEnd={paneId ? handleFileLineSelection : undefined}
      onLineCommentRequest={paneId
        ? (lineNumber) => handleFileLineSelection({ start: lineNumber, end: lineNumber })
        : undefined}
      inlineAnnotation={paneId && path && fileLineSelection
        ? {
            start: fileLineSelection.start,
            end: fileLineSelection.end,
            content: (
              <AnnotationInlineComposer
                paneId={paneId}
                draft={{
                  quotedText: fileLineSelection.quotedText,
                  target: {
                    kind: 'file',
                    path,
                    revision: fileLineSelection.revision,
                    startLine: fileLineSelection.start,
                    endLine: fileLineSelection.end,
                  },
                }}
                onCancel={() => setFileLineSelection(null)}
                onSubmitted={(submission) => {
                  const draft = {
                    quotedText: fileLineSelection.quotedText,
                    target: {
                      kind: 'file' as const,
                      path,
                      revision: fileLineSelection.revision,
                      startLine: fileLineSelection.start,
                      endLine: fileLineSelection.end,
                    },
                  };
                  setFileAnnotationHighlights((current) => retainAnnotationReference(current, {
                    start: fileLineSelection.start,
                    end: fileLineSelection.end,
                    reference: submission.reference,
                    comment: submission.comment,
                    draft,
                    present: true,
                  }));
                  setFileLineSelection(null);
                }}
              />
            ),
          }
        : undefined}
      annotationHighlights={visibleFileAnnotationHighlights.map((annotation) => ({
        key: annotation.reference.ref.refId,
        start: annotation.start,
        end: annotation.end,
        content: <AnnotationHighlightMarker paneId={paneId} annotation={annotation} />,
      }))}
      renderMarkdown={paneId && path
        ? (content) => (
            <AnnotationTextSelection
              paneId={paneId}
              prepareDraft={async (selection) => ({
                quotedText: selection.text,
                target: {
                  kind: 'file',
                  path,
                  revision: `sha256:${await sha256Text(latestContent)}`,
                },
              })}
            >
              {content}
            </AnnotationTextSelection>
          )
        : undefined}
      onOpen={onOpen}
      onAttachImage={onAttachImage}
      spreadsheetEditable={supportsSpreadsheetEditing}
      onSpreadsheetSaveControllerChange={handleSpreadsheetSaveControllerChange}
    />
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <div className="workbench-content-header justify-between">
        <div className="flex min-w-0 items-center gap-1">
          <FileBreadcrumbs path={path ?? ''} workspaceFolderName={workspaceFolderName} />
          {supportsEditing && saveCoordinator && (
            <FileSaveStatus coordinator={saveCoordinator} onReload={reloadFromDisk} />
          )}
          <div className="file-workbench-actions">
          {isMarkdown && (
            <Button
              variant={showSource ? 'secondary' : 'ghost'}
              size="icon-xs"
              onClick={toggleMarkdownSource}
              title={showSource ? t('view_rendered') : t('view_source')}
              aria-label={showSource ? t('view_rendered') : t('view_source')}
              aria-pressed={showSource}
            >
              {showSource
                ? <EyeIcon size="1em" data-icon="inline-start" aria-hidden />
                : <CodeIcon size="1em" data-icon="inline-start" aria-hidden />}
            </Button>
          )}
          </div>
        </div>
        <div className="file-workbench-actions mr-1">
          {paneId && path && preview?.revision && (kind === 'text' || isMarkdown) && (
            <AnnotationAction
              paneId={paneId}
              prepareDraft={async () => {
                const content = documentRef.current?.getContent() ?? latestContentRef.current ?? previewRef.current?.content ?? '';
                if (content.length > 262_144) throw new Error(t('annotation_target_too_large'));
                const digest = await sha256Text(content);
                return {
                  quotedText: content,
                  target: {
                    kind: 'file',
                    path,
                    revision: `sha256:${digest}`,
                  },
                };
              }}
            >
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={latestContent.length > 262_144}
                title={t('annotation_file')}
                aria-label={t('annotation_file')}
              >
                <AnnotationIcon data-icon="inline-start" aria-hidden />
              </Button>
            </AnnotationAction>
          )}
          {path && onOpen && (
            <Button variant="ghost" size="icon-xs" onClick={onOpen} title={t('open_in_editor')} aria-label={t('open_in_editor')}>
              <VscVscode data-icon="inline-start" aria-hidden />
            </Button>
          )}
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <main className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-background">
          {body}
          {closePromptOpen && saveCoordinator && onCancelClose && onConfirmClose && path && (
            <UnsavedChangesPrompt
              coordinator={saveCoordinator}
              path={path}
              onCancel={onCancelClose}
              onClose={onConfirmClose}
            />
          )}
        </main>
      </div>
    </div>
  );
}
