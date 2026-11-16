import { useEffect, useRef, type ReactNode } from 'react';
import { Loader2, MessageCircle, Palette, Plus, Settings, Unplug, Trash2, TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/ui/button';
import { ActionContextMenu } from '@/ui/action-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/ui/dropdown-menu';
import { Skeleton } from '@/ui/skeleton';
import { ToggleGroup, ToggleGroupItem } from '@/ui/toggle-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { shortcutsManager, useShortcuts, formatBinding } from '@/features/settings/lib/shortcuts-store';
import type { SpaceSummary } from '@shared/space-types';
import { SpaceIcon } from './SpaceIcon';

export type SpaceFooterActions = {
  onNewChat?: () => void;
  onNewIssue?: () => void;
  onOpenSettings?: () => void;
};

/** One mounted footer owns Space hotkeys; inline pickers never register duplicates. */
export function SpaceFooter({ spaces, activeSpaceId, activatingSpaceId, onSelect, onAddSpace, onCustomize, onDisconnect, onRemove, leading, actions, loading = false }: {
  spaces: SpaceSummary[];
  activeSpaceId: string;
  activatingSpaceId: string | null;
  onSelect: (id: string, keyboard?: boolean) => void;
  onAddSpace?: () => void;
  onCustomize: (space: SpaceSummary) => void;
  onDisconnect?: (space: SpaceSummary) => void;
  onRemove?: (space: SpaceSummary) => void;
  leading?: ReactNode;
  actions?: SpaceFooterActions;
  loading?: boolean;
}) {
  const { t } = useTranslation('sidebar');
  const bindings = useShortcuts();
  const strip = useRef<HTMLDivElement>(null);
  const createTrigger = useRef<HTMLButtonElement>(null);
  const selectedAction = useRef<(() => void) | null>(null);
  useEffect(() => () => { selectedAction.current = null; }, []);
  useEffect(() => {
    // Keep the selected icon visible without scrolling the page or animating keys.
    const selected = strip.current?.querySelector<HTMLButtonElement>('[aria-checked=true]');
    if (!selected) return;
    const parent = strip.current!;
    const icon = selected.getBoundingClientRect();
    const rail = parent.getBoundingClientRect();
    if (icon.left < rail.left) parent.scrollLeft -= rail.left - icon.left;
    else if (icon.right > rail.right) parent.scrollLeft += icon.right - rail.right;
  }, [activeSpaceId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || spaces.length < 2) return;
      const direction = shortcutsManager.matches('space.next', event) ? 1
        : shortcutsManager.matches('space.previous', event) ? -1 : 0;
      if (!direction) return;
      // Composer suggestion lists can remain mounted while hidden. Only an open,
      // visible overlay should prevent switching execution environments.
      const overlays = document.querySelectorAll<HTMLElement>('[role=dialog], [role=alertdialog], [role=menu], [role=listbox]');
      if (Array.from(overlays).some((element) => {
        // Closing overlays stay mounted through their exit animation.
        if (element.hasAttribute('data-closed') || element.hasAttribute('data-ending-style')) return false;
        if (element.dataset.spaceProgress === 'true') return false;
        const bounds = element.getBoundingClientRect();
        return bounds.width > 0 && bounds.height > 0 && getComputedStyle(element).visibility !== 'hidden';
      })) return;
      event.preventDefault();
      const index = spaces.findIndex((space) => space.id === activeSpaceId);
      const next = spaces[(index + direction + spaces.length) % spaces.length];
      if (next) onSelect(next.id, true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeSpaceId, onSelect, spaces]);

  return (
    <div className="no-drag grid min-w-0 grid-cols-[2rem_minmax(0,1fr)_2rem] items-center gap-1 py-1 group-data-[collapsible=icon]:grid-cols-1 group-data-[collapsible=icon]:justify-items-center">
      {leading ?? <span aria-hidden className="size-8 group-data-[collapsible=icon]:hidden" />}
      <div ref={strip} className="min-w-0 overflow-x-auto p-1 group-data-[collapsible=icon]:w-full">
        {loading ? <Skeleton aria-hidden className="mx-auto h-4 w-20 motion-reduce:animate-none" /> : (
        <ToggleGroup type="single" appearance="plain" variant="space" size="sm" value={activeSpaceId}
          aria-label={t('spaces')}
          className="flex w-max min-w-full justify-center gap-1 group-data-[collapsible=icon]:flex-col">
          {spaces.map((space) => {
            const busy = activatingSpaceId === space.id || space.status === 'connecting';
            const statusLabel = busy ? 'host_connecting'
              : space.status === 'runtime_failed' ? 'host_runtime_failed'
                : space.status === 'unreachable' ? 'host_unreachable'
                  : space.connected ? 'host_connected' : 'host_disconnected';
            return (
              <Tooltip key={space.id}>
                <ActionContextMenu deferSelectionUntilClose entries={[
                  { type: 'item', id: 'customize-space', label: t('customize_space'), icon: Palette, onSelect: () => onCustomize(space) },
                  ...(space.kind === 'ssh' ? [
                    { type: 'separator' as const },
                    { type: 'item' as const, id: 'disconnect-space', label: t('disconnect_space'), icon: Unplug, enabled: !!onDisconnect, onSelect: () => onDisconnect?.(space) },
                    { type: 'item' as const, id: 'remove-space', label: t('remove_space'), icon: Trash2, destructive: true, enabled: !!onRemove, onSelect: () => onRemove?.(space) },
                  ] : []),
                ]}>
                  <TooltipTrigger
                    render={
                      <ToggleGroupItem value={space.id} aria-label={`${t('switch_space')}: ${space.name}`}
                        // Selection is an explicit intent, not a toggle. The old
                        // icon may still be checked during two rapid selections.
                        onClick={() => onSelect(space.id)}
                        onKeyDown={(event) => {
                          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
                          event.preventDefault();
                          const bounds = event.currentTarget.getBoundingClientRect();
                          event.currentTarget.dispatchEvent(new MouseEvent('contextmenu', {
                            bubbles: true, cancelable: true, clientX: bounds.left + bounds.width / 2, clientY: bounds.top,
                          }));
                        }}
                        className="relative size-8 shrink-0 p-0" />
                    }
                  >
                    <SpaceIcon name={space.icon} strokeWidth={1.5} className="relative size-4" />
                    {space.id === activeSpaceId && (
                      <span aria-hidden className="absolute bottom-0.5 size-1 rounded-full bg-current" />
                    )}
                  </TooltipTrigger>
                </ActionContextMenu>
                <TooltipContent side="top" className="max-w-64">
                  <p className="truncate font-medium">{space.name}</p>
                  <p className="flex items-center gap-1.5 text-muted-foreground">
                    {busy && <Loader2 aria-hidden className="size-3 animate-spin" />}
                    {t(statusLabel)}
                  </p>
                  <p className="text-muted-foreground">{t('next_space')}: {formatBinding(bindings['space.next'])}</p>
                  <p className="text-muted-foreground">{t('space_context_hint')}</p>
                </TooltipContent>
              </Tooltip>
            );
          })}
        </ToggleGroup>
        )}
      </div>
      <div className="flex size-8 items-center justify-center">
        <DropdownMenu onOpenChange={open => { if (open) selectedAction.current = null; }}>
          <Tooltip>
            <TooltipTrigger
              render={
                <DropdownMenuTrigger
                  render={
                    <Button
                      ref={createTrigger}
                      variant="ghost"
                      size="icon"
                      className="size-8 text-sidebar-foreground hover:bg-hover hover:text-sidebar-foreground"
                      aria-label={t('create_menu')}
                    />
                  }
                />
              }
            >
              <Plus aria-hidden strokeWidth={1.5} />
            </TooltipTrigger>
            <TooltipContent side="top">{t('create_menu')}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent side="top" align="end" className="w-48" onCloseAutoFocus={event => {
            const action = selectedAction.current;
            selectedAction.current = null;
            if (!action) return;
            // Release the menu's modal layer before opening a sibling dialog.
            // Focus the trigger first so the dialog can restore it on close.
            event.preventDefault();
            createTrigger.current?.focus({ preventScroll: true });
            action();
          }}>
            <DropdownMenuGroup>
              <DropdownMenuItem disabled={!actions?.onNewChat} onSelect={() => { selectedAction.current = actions?.onNewChat ?? null; }}>
                <MessageCircle aria-hidden />{t('new_chat')}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!onAddSpace} onSelect={() => { selectedAction.current = onAddSpace ?? null; }}>
                <Plus aria-hidden />{t('new_space')}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!actions?.onNewIssue} onSelect={() => { selectedAction.current = actions?.onNewIssue ?? null; }}>
                <TriangleAlert aria-hidden />{t('new_issue')}
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem disabled={!actions?.onOpenSettings} onSelect={() => { selectedAction.current = actions?.onOpenSettings ?? null; }}>
                <Settings aria-hidden />{t('settings')}
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}
