import { Fragment, useEffect, useRef, type ElementType, type ReactElement } from 'react';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';

type ActionMenuIcon = ElementType;

export type ActionMenuEntry =
  | {
      type: 'item';
      id: string;
      label: string;
      icon?: ActionMenuIcon;
      enabled?: boolean;
      destructive?: boolean;
      onSelect: () => void;
    }
  | { type: 'separator' };

type ActionGroup = Extract<ActionMenuEntry, { type: 'item' }>[];

function groupActionMenuEntries(entries: readonly ActionMenuEntry[]): ActionGroup[] {
  const groups: ActionGroup[] = [];
  let current: ActionGroup = [];
  for (const entry of entries) {
    if (entry.type === 'separator') {
      if (current.length > 0) groups.push(current);
      current = [];
      continue;
    }
    current.push(entry);
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

function DropdownActionItems({ entries }: { entries: readonly ActionMenuEntry[] }) {
  return groupActionMenuEntries(entries).map((group, groupIndex) => (
    <Fragment key={group[0]!.id}>
      {groupIndex > 0 ? <DropdownMenuSeparator /> : null}
      <DropdownMenuGroup>
        {group.map((entry) => {
          const Icon = entry.icon;
          return (
            <DropdownMenuItem
              key={entry.id}
              disabled={entry.enabled === false}
              variant={entry.destructive ? 'destructive' : 'default'}
              onSelect={entry.onSelect}
            >
              {Icon ? <Icon aria-hidden /> : null}
              {entry.label}
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuGroup>
    </Fragment>
  ));
}

function ContextActionItems({ entries }: { entries: readonly ActionMenuEntry[] }) {
  return groupActionMenuEntries(entries).map((group, groupIndex) => (
    <Fragment key={group[0]!.id}>
      {groupIndex > 0 ? <ContextMenuSeparator /> : null}
      <ContextMenuGroup>
        {group.map((entry) => {
          const Icon = entry.icon;
          return (
            <ContextMenuItem
              key={entry.id}
              disabled={entry.enabled === false}
              variant={entry.destructive ? 'destructive' : 'default'}
              onSelect={entry.onSelect}
            >
              {Icon ? <Icon aria-hidden /> : null}
              {entry.label}
            </ContextMenuItem>
          );
        })}
      </ContextMenuGroup>
    </Fragment>
  ));
}

export function ActionDropdownMenu({
  entries,
  trigger,
  onOpenChange,
}: {
  entries: readonly ActionMenuEntry[];
  trigger: ReactElement;
  onOpenChange?: (open: boolean) => void;
}) {
  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger render={trigger} />
      <DropdownMenuContent side="right" align="start">
        <DropdownActionItems entries={entries} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ActionContextMenu({
  children,
  entries,
  onOpenChange,
  deferSelectionUntilClose = false,
}: {
  children: ReactElement;
  entries: readonly ActionMenuEntry[];
  onOpenChange?: (open: boolean) => void;
  /** Release this menu's modal layer before opening a sibling dialog. */
  deferSelectionUntilClose?: boolean;
}) {
  const pendingSelection = useRef<(() => void) | null>(null);
  useEffect(() => () => { pendingSelection.current = null; }, []);
  const menuEntries = deferSelectionUntilClose ? entries.map(entry => entry.type === 'item'
    ? { ...entry, onSelect: () => { pendingSelection.current = entry.onSelect; } }
    : entry) : entries;
  return (
    <ContextMenu onOpenChange={open => {
      if (open) pendingSelection.current = null;
      onOpenChange?.(open);
    }}>
      <ContextMenuTrigger render={children} />
      <ContextMenuContent onCloseAutoFocus={event => {
        const selection = pendingSelection.current;
        pendingSelection.current = null;
        if (!selection) return;
        event.preventDefault();
        selection();
      }}>
        <ContextActionItems entries={menuEntries} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

type AnchorRect = Readonly<{
  top: number;
  left: number;
  width: number;
  height: number;
}>;

export function AnchoredActionMenu({
  anchorRect,
  entries,
  onClose,
}: {
  anchorRect: AnchorRect;
  entries: readonly ActionMenuEntry[];
  onClose: () => void;
}) {
  return (
    <DropdownMenu
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DropdownMenuTrigger
        nativeButton={false}
        render={
          <span
            className="pointer-events-none fixed"
            style={{
              left: anchorRect.left,
              top: anchorRect.top,
              width: anchorRect.width,
              height: anchorRect.height,
            }}
          />
        }
      />
      <DropdownMenuContent
        side="right"
        align="start"
        sideOffset={anchorRect.width === 0 ? 2 : 4}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <DropdownActionItems entries={entries} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
