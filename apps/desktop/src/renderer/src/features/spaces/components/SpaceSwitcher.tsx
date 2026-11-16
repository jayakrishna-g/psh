import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, CirclePlus, Loader2, Palette, Trash2, Unplug } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import { ConfirmDialog } from '@/ui/confirm-dialog';
import { queryKeys } from '@/lib/query-keys';
import { notify } from '@/features/notifications/notification-toast';
import { getElectronAPI } from '@/lib/rpc';
import { useActiveSpace } from '@/providers/space-provider';
import { useUser } from '@/providers/host-state-provider';
import { SpaceIcon } from './SpaceIcon';
import { SpacePreferencesDialog } from './SpacePreferencesDialog';
import { SpaceFooter, type SpaceFooterActions } from './SpaceFooter';
import { AddSpaceDialog } from './AddSpaceDialog';
import { useSpaceNavigation } from '../SpaceNavigationProvider';
import { LOCAL_SPACE_ID, type SpaceLifecycleRequest, type SpaceSummary, type SpacesSnapshot } from '@shared/space-types';
import { settle } from '@/lib/settle';

export function SpaceSwitcher({
  onSelect,
  allowCreate = false,
  variant = 'sidebar',
  footerLeading,
  footerActions,
}: {
  onSelect?: () => void;
  allowCreate?: boolean;
  variant?: 'sidebar' | 'inline' | 'footer';
  footerLeading?: ReactNode;
  footerActions?: SpaceFooterActions;
}) {
  const { t } = useTranslation('sidebar');
  const accountId = useUser()?.id;
  const queryClient = useQueryClient();
  const router = useRouter();
  const {
    activeSpace,
    spaces,
    activatingSpaceId,
    isReady,
    isLoading,
  } = useActiveSpace();
  const { selectSpace, captureSelection } = useSpaceNavigation();
  const menuSelection = useRef<(() => boolean) | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [editingSpace, setEditingSpace] = useState<{ accountId: string; space: SpaceSummary } | null>(null);
  // Customization is local presentation, so offline/inactive Spaces remain
  // editable. Its draft still belongs to the account and exact opening.
  const customization = editingSpace && editingSpace.accountId === accountId
    && spaces.some(space => space.id === editingSpace.space.id) ? editingSpace : null;
  useEffect(() => {
    if (editingSpace && !customization) setEditingSpace(null);
  }, [customization, editingSpace]);
  const customizeSpace = useCallback((space: SpaceSummary) => {
    if (accountId) setEditingSpace({ accountId, space });
  }, [accountId]);
  const [addingSpace, setAddingSpace] = useState(false);
  const [lifecycle, setLifecycle] = useState<{ action: 'disconnect' | 'remove'; request: SpaceLifecycleRequest } | null>(null);
  const changingConnection = useRef(false);
  const current = useRef({ accountId, spaces, activeSpace });
  useLayoutEffect(() => {
    current.current = { accountId, spaces, activeSpace };
  });
  const lifecycleSpace = lifecycle && lifecycle.request.accountId === accountId
    ? spaces.find(space => space.id === lifecycle.request.spaceId && space.generation === lifecycle.request.generation) : null;
  const manage = (space: SpaceSummary, action: 'disconnect' | 'remove') => {
    if (accountId && space.kind === 'ssh' && !changingConnection.current) {
      setLifecycle({ action, request: { accountId, spaceId: space.id, generation: space.generation } });
    }
  };
  const confirmLifecycle = async () => {
    if (!lifecycle || !lifecycleSpace || changingConnection.current) return;
    const opening = lifecycle;
    const wasActive = activeSpace.id === opening.request.spaceId;
    const selectionIsCurrent = captureSelection();
    const openingHref = router.state.location.href;
    changingConnection.current = true;
    const settled = await settle(async () => {
      const api = getElectronAPI();
      const result = await (opening.action === 'remove' ? api.removeSpace(opening.request) : api.disconnectSpace(opening.request));
      if (!mounted.current || current.current.accountId !== opening.request.accountId) return;
      void Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.spaces() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.workspaces() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.remoteWorkspaces() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.remoteHosts() }),
      ]);
      // A pushed selection can reach the query cache before React commits it.
      // Use that live projection, and never move over a newer selection/page.
      const live = queryClient.getQueryData<SpacesSnapshot>(queryKeys.accountSpaces(opening.request.accountId));
      if (opening.action === 'remove' && wasActive && result.activeSpaceId === LOCAL_SPACE_ID
        && selectionIsCurrent() && router.state.location.href === openingHref
        && live && (live.activeSpaceId === LOCAL_SPACE_ID || live.activeSpaceId === opening.request.spaceId)) {
        await selectSpace(LOCAL_SPACE_ID, undefined, { href: '/workspace', replace: true });
      }
    });
    if (!settled.ok) {
      const error = settled.error;
      if (mounted.current && current.current.accountId === opening.request.accountId) notify.danger(t('space_change_failed'), {
        description: error instanceof Error ? error.message : String(error),
      });
    }
    changingConnection.current = false;
    if (mounted.current) setLifecycle(value => value === opening ? null : value);
  };

  const select = useCallback(async (spaceId: string, keyboard = false) => {
    const selected = await settle(async () => {
      onSelect?.();
      await selectSpace(spaceId, undefined, undefined, { restoreFocus: keyboard });
    });
    if (selected.ok) return;
    const { error } = selected;
    const selectionIsCurrent = captureSelection();
    // Newly saved machines may not have reached this render's snapshot yet.
    const latestSpaces = await getElectronAPI().listSpaces().catch(() => null);
    const latestSpace = latestSpaces?.spaces.find((candidate) => candidate.id === spaceId);
    const space = latestSpace ?? spaces.find((candidate) => candidate.id === spaceId);
    if (!mounted.current || !selectionIsCurrent() || latestSpaces?.activeSpaceId !== spaceId) return;
    if (space?.failure?.interactiveAuthRequired) return; // Shared connection dialog owns authentication.
    // The selected machine's notice already owns this failure and its Retry.
    // Only suppress a confirmed current failure, never an unexpected error
    // or a status borrowed from the pre-activation render.
    if (latestSpace && !latestSpace.connected
      && (latestSpace.status === 'unreachable' || latestSpace.status === 'runtime_failed')) return;
    notify.danger(t('space_switch_failed'), {
      description: error instanceof Error ? error.message : String(error),
    });
  }, [captureSelection, onSelect, selectSpace, spaces, t]);

  if (!isReady) return variant === 'footer'
    ? <SpaceFooter spaces={[]} activeSpaceId="" activatingSpaceId={null} onSelect={() => {}} onCustomize={() => {}}
      leading={footerLeading} actions={{ ...footerActions, onNewChat: undefined }} loading={isLoading} />
    : <Button variant="ghost" size="sm" disabled aria-label={t(isLoading ? 'spaces_loading' : 'spaces_load_failed')}>
      {t('spaces')}
    </Button>;

  const menu = (
    <DropdownMenu onOpenChange={open => { if (open) menuSelection.current = captureSelection(); }}>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className={cn('no-drag flex min-w-0 items-center gap-2 rounded-lg text-left text-sm font-medium transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring',
              variant === 'sidebar' ? 'h-9 w-full px-2 text-sidebar-foreground hover:bg-hover group-data-[collapsible=icon]:size-8 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-0' : 'h-8 max-w-48 px-1.5 text-foreground hover:bg-hover')}
            aria-label={`${t('switch_space')}: ${activeSpace.name}`}
          />
        }
      >
        <SpaceIcon name={activeSpace.icon} strokeWidth={1.5} className="size-4 shrink-0" />
        <span className={cn('min-w-0 flex-1 truncate', variant === 'sidebar' && 'group-data-[collapsible=icon]:hidden')}>{activeSpace.name}</span>
        <ChevronDown className="size-3.5 shrink-0 opacity-60 group-data-[collapsible=icon]:hidden" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side={variant === 'footer' ? 'top' : 'bottom'} sideOffset={6} className="w-64"
        onCloseAutoFocus={event => { if (menuSelection.current && !menuSelection.current()) event.preventDefault(); }}>
        <DropdownMenuGroup>
        <DropdownMenuLabel>{t('spaces')}</DropdownMenuLabel>
        {spaces.map((space) => {
          const busy = activatingSpaceId === space.id || space.status === 'connecting';
          return (
            <DropdownMenuItem
              key={space.id}
              className="gap-2"
              onSelect={() => void select(space.id)}
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg" style={{ backgroundColor: `${space.color}66` }}>
                {busy ? <Loader2 className="size-4 animate-spin" /> : <SpaceIcon name={space.icon} className="size-4" />}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate">{space.name}</div>
                {space.connection ? (
                  <div className="truncate text-xs text-muted-foreground">
                    {space.connection.user}@{space.connection.host}
                  </div>
                ) : null}
              </div>
              {space.id === activeSpace.id ? <Check className="size-4" /> : null}
            </DropdownMenuItem>
          );
        })}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem onSelect={() => customizeSpace(activeSpace)}>
            <Palette className="size-4" />
            {t('customize_space')}
          </DropdownMenuItem>
          {activeSpace.kind === 'ssh' && <>
            <DropdownMenuItem onSelect={() => manage(activeSpace, 'disconnect')}><Unplug />{t('disconnect_space')}</DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onSelect={() => manage(activeSpace, 'remove')}><Trash2 />{t('remove_space')}</DropdownMenuItem>
          </>}
        {allowCreate ? (
          <>
            <DropdownMenuItem className="gap-2" onSelect={() => setAddingSpace(true)}>
              <CirclePlus className="size-4" />
              {t('add_space')}
            </DropdownMenuItem>
          </>
        ) : null}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <>
      {variant === 'footer' ? (
        <SpaceFooter spaces={spaces} activeSpaceId={activeSpace.id} activatingSpaceId={activatingSpaceId}
          leading={footerLeading} actions={footerActions}
          onSelect={select} onCustomize={customizeSpace} onDisconnect={space => manage(space, 'disconnect')} onRemove={space => manage(space, 'remove')}
          onAddSpace={allowCreate ? () => setAddingSpace(true) : undefined} />
      ) : menu}
    {customization && <SpacePreferencesDialog key={`${customization.accountId}:${customization.space.id}`}
      space={customization.space}
      onClose={() => setEditingSpace(current => current === customization ? null : current)} />}
    {addingSpace && allowCreate && <AddSpaceDialog onClose={() => setAddingSpace(false)} />}
    {lifecycleSpace && lifecycle && <ConfirmDialog open
      title={t(lifecycle.action === 'remove' ? 'space_remove_title' : 'space_disconnect_title', { name: lifecycleSpace.name })}
      description={t(lifecycle.action === 'remove' ? 'space_remove_warning' : 'space_disconnect_warning')}
      confirmLabel={t(lifecycle.action === 'remove' ? 'remove_space' : 'space_disconnect_confirm')}
      variant={lifecycle.action === 'remove' ? 'destructive' : 'default'}
      onOpenChange={open => { if (!open) setLifecycle(null); }} onConfirm={() => void confirmLifecycle()} />}
    </>
  );
}
