import { GitBranch, FolderOpenIcon, LoaderIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RuntimeRepositoriesClient } from 'cairnly-runtime-bindings/git';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/ui/dialog';
import { IconButton } from '@/ui/icon-button';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { formatBytes } from '@/lib/format-bytes';
import { abbreviateHomePath } from '@/lib/display-path';
import { showInFileManagerKey } from '@/lib/file-manager';
import type { WorktreeFolderUsage } from 'cairnly-runtime-bindings/storage';
import { getElectronAPI } from '@/lib/rpc';
import { formatRelativeTime } from '@/features/settings/lib/runtime-format';
import { settle } from '@/lib/settle';

/** Files of each kind the uncommitted-changes confirmation names. */
const NAMED_FILES = 8;

export type WorktreeProject = { id: string; label: string; root: string };

export type WorktreeRemoval = {
  name: string;
  bytes: number;
  /** The project in the worktree that could not be taken out of the app, and why. */
  projectFailure: { name: string; detail: string } | null;
};

/**
 * Manage worktrees: the ones Cairnly made, largest first, and removing them.
 * Removing deletes the folder through git (its branch and commits stay);
 * uncommitted changes are named and need a second yes.
 */
export function WorktreesDialog({ open, onOpenChange, root, worktrees, loading, projects, runtimeUrl, local, removeProject, onRemoved }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  root: string | null;
  worktrees: readonly WorktreeFolderUsage[];
  loading: boolean;
  /** Projects the app lists, to tell which worktree one of them uses. */
  projects: readonly WorktreeProject[];
  runtimeUrl: string | null;
  /** The worktrees are on this computer: its file manager shows them, its Recycle bin takes a removed project's chats. */
  local: boolean;
  /** Takes a project out of the app once its worktree is gone. */
  removeProject: (projectId: string) => Promise<void>;
  onRemoved: (removal: WorktreeRemoval) => void;
}) {
  const { t, i18n } = useTranslation('settings');
  const { confirm, confirmDialog } = useConfirmDialog();
  const [busy, setBusy] = useState<string | null>(null);
  const [phase, setPhase] = useState<'checking' | 'removing'>('checking');
  const [error, setError] = useState<string | null>(null);
  const revealLabel = t(showInFileManagerKey(getElectronAPI().platform));
  const projectOf = (worktree: WorktreeFolderUsage) =>
    projects.find((project) => samePath(project.root, worktree.path)) ?? null;

  const remove = async (worktree: WorktreeFolderUsage) => {
    if (!runtimeUrl) return;
    const client = new RuntimeRepositoriesClient(runtimeUrl);
    const project = projectOf(worktree);
    setBusy(worktree.path);
    setPhase('checking');
    setError(null);
    const settled = await settle(async () => {
      const status = await client.managedWorktreeStatus(worktree.path);
      const branch = status.branch ?? worktree.branch;
      const confirmed = await confirm({
        title: t('storage_worktree_remove_title', { name: worktree.name }),
        description: (
          <>
            {branch
              ? t('storage_worktree_remove_desc', { size: formatBytes(worktree.bytes), branch })
              : t('storage_worktree_remove_desc_detached', { size: formatBytes(worktree.bytes) })}
            {status.ignoredCount > 0 ? ` ${t('storage_worktree_ignored', { count: status.ignoredCount })}` : null}
            {project
              ? ` ${t(local ? 'storage_worktree_project_note' : 'storage_worktree_project_note_remote', { name: project.label })}`
              : null}
          </>
        ),
        confirmLabel: t('storage_worktree_remove'),
        variant: 'destructive',
      });
      if (!confirmed) return;
      const uncommitted = status.changedCount + status.untrackedCount;
      if (uncommitted > 0) {
        const files = [...status.changed, ...status.untracked].slice(0, NAMED_FILES);
        const losing = await confirm({
          title: t('storage_worktree_dirty_title', { name: worktree.name }),
          description: (
            <span className="block space-y-2">
              <span className="block">{t('storage_worktree_dirty_desc', { count: uncommitted })}</span>
              <span className="block rounded-md bg-muted/40 px-2.5 py-1.5 font-mono text-xs">
                {files.map((file) => <span key={file} className="block truncate">{file}</span>)}
                {uncommitted > files.length ? (
                  <span className="block text-muted-foreground">{t('storage_worktree_more_files', { count: uncommitted - files.length })}</span>
                ) : null}
              </span>
            </span>
          ),
          confirmLabel: t('storage_worktree_remove_anyway'),
          variant: 'destructive',
        });
        if (!losing) return;
      }
      if (status.activeAgentCount > 0) {
        const stopping = await confirm({
          title: t('storage_worktree_agents_title', { name: worktree.name }),
          description: t('storage_worktree_agents_desc', { count: status.activeAgentCount }),
          confirmLabel: t('storage_worktree_stop_and_remove'),
          variant: 'destructive',
        });
        if (!stopping) return;
      }
      setPhase('removing');
      await client.removeManagedWorktree(worktree.path, {
        // Git also refuses ignored files (dependencies, build output) without force.
        force: uncommitted + status.ignoredCount > 0,
        stopAgents: status.activeAgentCount > 0,
      });
      // A project in that folder now points at nothing.
      let projectFailure: WorktreeRemoval['projectFailure'] = null;
      if (project) {
        try {
          await removeProject(project.id);
        } catch (cause) {
          projectFailure = { name: project.label, detail: cause instanceof Error ? cause.message : String(cause) };
        }
      }
      onRemoved({ name: worktree.name, bytes: worktree.bytes, projectFailure });
    });
    if (!settled.ok) {
      const cause = settled.error;
      setError(t('storage_worktree_remove_failed', {
        name: worktree.name,
        detail: cause instanceof Error ? cause.message : String(cause),
      }));
    }
    setBusy(null);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="max-w-2xl gap-3">
        <DialogHeader>
          <DialogTitle>{t('storage_worktrees_title')}</DialogTitle>
          <DialogDescription>
            {t('storage_worktrees_dialog_desc', { path: root ? abbreviateHomePath(root) : '~/.cairnly-workspaces/worktrees' })}
          </DialogDescription>
        </DialogHeader>
        {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
        <div className="max-h-96 min-h-24 overflow-y-auto rounded-md border border-border/50">
          {loading && worktrees.length === 0 ? (
            <p className="flex items-center justify-center gap-2 px-4 py-6 text-xs text-muted-foreground">
              <LoaderIcon className="size-3.5 animate-spin" aria-hidden />
              {t('storage_worktrees_measuring')}
            </p>
          ) : worktrees.length === 0 ? (
            <p className="px-4 py-6 text-center text-xs text-muted-foreground">{t('storage_worktrees_empty')}</p>
          ) : (
            <ul className="divide-y divide-border/40">
              {worktrees.map((worktree) => {
                const project = projectOf(worktree);
                const repository = worktree.repositoryRoot ? worktree.repositoryRoot.split(/[\\/]/).pop() : null;
                return (
                  <li key={worktree.path} className="flex min-w-0 items-center gap-3 px-3 py-2">
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm" title={worktree.path}>{worktree.name}</span>
                      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                        {repository ? <span className="shrink-0">{repository}</span> : null}
                        <GitBranch className="size-3 shrink-0" aria-hidden />
                        <span className="truncate font-mono">{worktree.branch ?? t('storage_worktree_detached')}</span>
                        <span className="shrink-0">·</span>
                        <span className="truncate">
                          {project ? t('storage_worktree_project', { name: project.label }) : t('storage_worktree_not_project')}
                        </span>
                        {worktree.modifiedAt ? (
                          <span className="hidden shrink-0 sm:inline">· {formatRelativeTime(worktree.modifiedAt, i18n.language)}</span>
                        ) : null}
                      </span>
                    </span>
                    <span className="w-16 shrink-0 text-right text-sm tabular-nums">{formatBytes(worktree.bytes)}</span>
                    {local ? (
                      <IconButton
                        icon={FolderOpenIcon}
                        label={revealLabel}
                        onClick={() => void getElectronAPI().showItemInFolder(worktree.path)}
                      />
                    ) : null}
                    <Button
                      size="xs"
                      variant="ghost"
                      className="text-destructive hover:text-destructive"
                      disabled={busy !== null || !runtimeUrl}
                      onClick={() => void remove(worktree)}
                    >
                      {busy === worktree.path ? <LoaderIcon size="1em" className="animate-spin" /> : <Trash2Icon size="1em" />}
                      {busy !== worktree.path
                        ? t('storage_worktree_remove')
                        : phase === 'checking' ? t('storage_worktree_checking') : t('storage_removing')}
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {confirmDialog}
      </DialogContent>
    </Dialog>
  );
}

function samePath(left: string, right: string): boolean {
  const normal = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '');
  return normal(left) === normal(right);
}
