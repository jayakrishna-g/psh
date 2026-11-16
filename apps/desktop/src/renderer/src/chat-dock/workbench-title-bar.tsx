/**
 * A full-screen workbench's tab strip as its chat's top bar.
 *
 * Without the custom title bar (macOS), a chat's top bar is a row of its own
 * above the conversation. Full screen, the conversation is one of the
 * workbench's tabs, so that row sat under the tab strip and went with the tab
 * whenever a tool tab showed. Instead the bar moves into the strip of the
 * group holding the pane's conversation: its title ahead of the tabs, which
 * also keeps them out from under the traffic lights, and its controls at the
 * far end, while the strip's free space drags the window as the row did.
 *
 * The strip shows the bar of the chat tab the reader is on. A chat still
 * loading (or failed) has no bar yet, so the pane's own chat stands in, and
 * with no bar at all the strip still offers the way out of full screen.
 */

import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { IDockviewHeaderActionsProps } from 'dockview';
import { shouldUseCustomTitleBar } from '@/shell/custom-title-bar';
import { PaneFullScreenButton } from './PaneFullScreenButton';
import { TabStripScrollLeft } from './TabStripScrollArrows';
import { WorkbenchSplitButton } from './WorkbenchSplitButton';
import { NavigatorToggleButton } from './NavigatorToggleButton';
import { PANE_CHAT_TAB_ID } from './tool-panels';
import {
  focusedHostedChat,
  onWorkbenchFocusedChatChange,
  sameChat,
  workbenchPaneChat,
  type HostedChat,
} from './workbench-chat-tabs';

type Side = 'start' | 'end';

/** Per pane: the strip slots its top bar can render into. */
const slots = new Map<string, Partial<Record<Side, HTMLElement>>>();
/** Per pane: the chats whose top bars are mounted. */
const bars = new Map<string, Set<string>>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

const chatKey = (chat: HostedChat) => `${chat.workspaceId}\u001f${chat.chatId}`;

/** A strip offers one side of its header to the pane's top bar; returns the withdrawal. */
export function offerTitleBarSlot(paneId: string, side: Side, element: HTMLElement): () => void {
  slots.set(paneId, { ...slots.get(paneId), [side]: element });
  notify();
  return () => {
    const current = slots.get(paneId);
    if (current?.[side] !== element) return;
    const rest = { ...current };
    delete rest[side];
    if (rest.start || rest.end) slots.set(paneId, rest);
    else slots.delete(paneId);
    notify();
  };
}

/** A chat's top bar is mounted in the pane; returns its unmounting. */
export function registerTopBar(paneId: string, chat: HostedChat): () => void {
  const key = chatKey(chat);
  bars.set(paneId, new Set(bars.get(paneId)).add(key));
  notify();
  return () => {
    const current = bars.get(paneId);
    if (!current?.has(key)) return;
    const rest = new Set(current);
    rest.delete(key);
    if (rest.size > 0) bars.set(paneId, rest);
    else bars.delete(paneId);
    notify();
  };
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  const stopFocus = onWorkbenchFocusedChatChange(onChange);
  return () => {
    listeners.delete(onChange);
    stopFocus();
  };
}

/** Whose bar a full-screen pane's strip shows, or null for none (or no full screen). */
function stripOwner(paneId: string): HostedChat | null {
  const paneChat = workbenchPaneChat(paneId);
  if (!paneChat) return null;
  const mounted = bars.get(paneId);
  const focused = focusedHostedChat(paneId) ?? paneChat;
  if (mounted?.has(chatKey(focused))) return focused;
  return mounted?.has(chatKey(paneChat)) ? paneChat : null;
}

/**
 * One side of a strip's header. Only the group holding the pane's
 * conversation offers it, and that tab exists only in full screen.
 */
function TitleBarSlot({ side, panels }: IDockviewHeaderActionsProps & { side: Side }) {
  const tabPaneId = panels.find((panel) => panel.id === PANE_CHAT_TAB_ID)?.params?.paneId;
  const paneId = typeof tabPaneId === 'string' && !shouldUseCustomTitleBar() ? tabPaneId : null;
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const ownerSnapshot = () => (paneId ? stripOwner(paneId) !== null : true);
  const hasOwner = useSyncExternalStore(subscribe, ownerSnapshot, ownerSnapshot);
  useEffect(() => {
    if (!paneId || !element) return;
    return offerTitleBarSlot(paneId, side, element);
  }, [element, paneId, side]);
  if (!paneId) return null;
  return (
    <div className="flex h-full min-w-0 items-center" data-workbench-title-bar={side}>
      <div ref={setElement} className="contents" />
      {side === 'end' && !hasOwner && (
        <PaneFullScreenButton paneId={paneId} className="h-7 w-7 rounded-md" />
      )}
    </div>
  );
}

/** The strip's start: the top bar's title in full screen, then the scroll-left chevron. */
export function WorkbenchStripStart(props: IDockviewHeaderActionsProps) {
  return (
    <div className="flex h-full min-w-0 items-center">
      <TitleBarSlot {...props} side="start" />
      <TabStripScrollLeft {...props} />
    </div>
  );
}

/** The strip's far end: in full screen the top bar's controls and the group's split; then the tab's navigator toggle, beside the navigator. */
export function WorkbenchStripEnd(props: IDockviewHeaderActionsProps) {
  return (
    <div className="flex h-full items-center gap-1 pr-1">
      <TitleBarSlot {...props} side="end" />
      <WorkbenchSplitButton {...props} />
      <NavigatorToggleButton />
    </div>
  );
}

/** Where a top bar goes: its own row, the tab strip, or nowhere. */
export type TopBarPlacement =
  | { kind: 'row' }
  | { kind: 'strip'; start: HTMLElement; end: HTMLElement }
  | { kind: 'hidden' };

const ROW: TopBarPlacement = { kind: 'row' };
const HIDDEN: TopBarPlacement = { kind: 'hidden' };

function stripOwnership(paneId: string | null | undefined, chat: HostedChat | null): 'row' | 'owner' | 'other' {
  if (!paneId || !chat || shouldUseCustomTitleBar()) return 'row';
  if (!workbenchPaneChat(paneId)) return 'row';
  return sameChat(stripOwner(paneId), chat) ? 'owner' : 'other';
}

/**
 * Where the top bar of `chat`, shown in pane `paneId`, goes: its own row; or,
 * full screen without the custom title bar, the tab strip while it is the bar
 * the strip shows (see stripOwner), and nowhere while another is.
 */
export function useTopBarPlacement(paneId: string | null | undefined, chat: HostedChat | null): TopBarPlacement {
  const ownershipSnapshot = () => stripOwnership(paneId, chat);
  const startSnapshot = () => (paneId ? slots.get(paneId)?.start ?? null : null);
  const endSnapshot = () => (paneId ? slots.get(paneId)?.end ?? null : null);
  const ownership = useSyncExternalStore(subscribe, ownershipSnapshot, ownershipSnapshot);
  const start = useSyncExternalStore(subscribe, startSnapshot, startSnapshot);
  const end = useSyncExternalStore(subscribe, endSnapshot, endSnapshot);
  const workspaceId = chat?.workspaceId;
  const chatId = chat?.chatId;
  useEffect(() => {
    if (!paneId || !workspaceId || !chatId || shouldUseCustomTitleBar()) return;
    return registerTopBar(paneId, { workspaceId, chatId });
  }, [chatId, paneId, workspaceId]);
  return useMemo(() => {
    if (ownership === 'row') return ROW;
    // The owner waits for the strip's slots, which mount with its header.
    if (ownership === 'other' || !start || !end) return HIDDEN;
    return { kind: 'strip', start, end };
  }, [end, ownership, start]);
}

/** A top bar in the tab strip: its title before the tabs, its controls at the end. */
export function WorkbenchTitleBar({
  placement,
  start,
  end,
}: {
  placement: Extract<TopBarPlacement, { kind: 'strip' }>;
  start: ReactNode;
  end: ReactNode;
}) {
  return (
    <>
      {createPortal(
        <div className="drag flex h-full min-w-0 items-center gap-1.5 pr-2">{start}</div>,
        placement.start,
      )}
      {createPortal(
        <div className="drag flex h-full items-center gap-1.5 pl-2">{end}</div>,
        placement.end,
      )}
    </>
  );
}
