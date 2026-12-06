import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LoaderIcon, Trash2Icon } from 'lucide-react';
import { purgeChat } from 'cairnly-runtime-bindings/api';
import { Button } from '@/ui/button';
import { Checkbox } from '@/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/ui/dialog';
import { SegmentedControl } from '@/ui/segmented-control';
import { StatusBadge } from '@/ui/status';
import { useConfirmDialog } from '@/ui/confirm-dialog';
import { formatBytes } from '@/lib/format-bytes';
import { deleteChatWithUiCleanup } from '@/features/chat/delete-chat-with-cleanup';
import { formatRelativeTime } from '@/features/settings/lib/runtime-format';
import { inactiveFor, type ChatCleanupRow } from '@/features/settings/lib/storage-breakdown';

type IdleFilter = '30' | '90' | 'all';

export type ChatCleanupResult = { deleted: number; freedBytes: number; failed: Array<{ title: string; detail: string }> };

/**
 * Clean up old chats: pick chats, largest first, and delete them for good.
 * A chat still in a project is archived first (closing its tabs), as the
 * runtime only deletes archived chats.
 */
export function ChatCleanupDialog({ open, onOpenChange, rows, runtimeUrl, onDone }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  rows: readonly ChatCleanupRow[];
  runtimeUrl: string | null;
  onDone: (result: ChatCleanupResult) => void;
}) {
  const { t, i18n } = useTranslation(['settings', 'chat', 'common']);
  const { confirm, confirmDialog } = useConfirmDialog();
  const [idle, setIdle] = useState<IdleFilter>('30');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  const visible = useMemo(
    () => inactiveFor(rows, idle === 'all' ? null : Number(idle), Date.now()),
    [idle, rows],
  );
  const chosen = visible.filter((row) => selected.has(row.key));
  const chosenBytes = chosen.reduce((total, row) => total + row.bytes, 0);
  const allChosen = visible.length > 0 && chosen.length === visible.length;
  const busy = progress !== null;
  const title = (row: ChatCleanupRow) => row.title || t('chat:new_chat_title');

  const toggle = (key: string, on: boolean) => setSelected((current) => {
    const next = new Set(current);
    if (on) next.add(key);
    else next.delete(key);
    return next;
  });

  const remove = async () => {
    if (!runtimeUrl || chosen.length === 0) return;
    const confirmed = await confirm({
      title: t('storage_cleanup_confirm_title', { count: chosen.length }),
      description: t('storage_cleanup_confirm_desc', { size: formatBytes(chosenBytes) }),
      confirmLabel: t('storage_cleanup_delete'),
      variant: 'destructive',
    });
    if (!confirmed) return;
    const result: ChatCleanupResult = { deleted: 0, freedBytes: 0, failed: [] };
    setProgress({ done: 0, total: chosen.length });
    for (const [index, row] of chosen.entries()) {
      try {
        if (row.place !== 'archived') await deleteChatWithUiCleanup(runtimeUrl, row.workspaceId, row.chatId);
        await purgeChat(runtimeUrl, row.workspaceId, row.chatId);
        result.deleted += 1;
        result.freedBytes += row.bytes;
      } catch (error) {
        result.failed.push({ title: title(row), detail: error instanceof Error ? error.message : String(error) });
      }
      setProgress({ done: index + 1, total: chosen.length });
    }
    setProgress(null);
    setSelected(new Set());
    onDone(result);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="max-w-2xl gap-3">
        <DialogHeader>
          <DialogTitle>{t('storage_cleanup_title')}</DialogTitle>
          <DialogDescription>{t('storage_cleanup_dialog_desc')}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl
            value={idle}
            onValueChange={(value) => setIdle(value)}
            ariaLabel={t('storage_cleanup_filter')}
            options={[
              { value: '30' as const, label: t('storage_cleanup_idle_30') },
              { value: '90' as const, label: t('storage_cleanup_idle_90') },
              { value: 'all' as const, label: t('storage_cleanup_idle_all') },
            ]}
          />
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={allChosen}
              disabled={visible.length === 0 || busy}
              onCheckedChange={(on) => setSelected(on === true ? new Set(visible.map((row) => row.key)) : new Set())}
            />
            {t('storage_cleanup_select_all')}
          </label>
        </div>

        <div className="max-h-96 min-h-24 overflow-y-auto rounded-md border border-border/50">
          {visible.length === 0 ? (
            <p className="px-4 py-6 text-center text-xs text-muted-foreground">{t('storage_cleanup_empty')}</p>
          ) : (
            <ul className="divide-y divide-border/40">
              {visible.map((row) => (
                <li key={row.key}>
                  <label className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-hover/60">
                    <Checkbox
                      checked={selected.has(row.key)}
                      disabled={busy}
                      onCheckedChange={(on) => toggle(row.key, on === true)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate text-sm">{title(row)}</span>
                        {row.place === 'archived' ? <StatusBadge tone="muted">{t('storage_chat_archived')}</StatusBadge> : null}
                        {row.place === 'removed-project' ? <StatusBadge tone="muted">{t('storage_chat_removed_project')}</StatusBadge> : null}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {[
                          row.projectLabel,
                          row.lastActiveAt !== null
                            ? t('storage_chat_last_active', { when: formatRelativeTime(row.lastActiveAt, i18n.language) })
                            : null,
                        ].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    <span className="w-16 shrink-0 text-right text-sm tabular-nums">{formatBytes(row.bytes)}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </div>

        <DialogFooter className="items-center sm:justify-between">
          <span className="text-xs text-muted-foreground">
            {busy
              ? t('storage_cleanup_deleting', { done: progress.done, total: progress.total })
              : t('storage_cleanup_selected', { count: chosen.length, size: formatBytes(chosenBytes) })}
          </span>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
              {t('common:cancel')}
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={busy || chosen.length === 0 || !runtimeUrl}
              onClick={() => void remove()}
            >
              {busy ? <LoaderIcon size="1em" className="animate-spin" /> : <Trash2Icon size="1em" />}
              {t('storage_cleanup_delete')}
            </Button>
          </div>
        </DialogFooter>
        {confirmDialog}
      </DialogContent>
    </Dialog>
  );
}
