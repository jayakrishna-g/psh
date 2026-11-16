import type { LucideIcon } from 'lucide-react';
import type { ActionId } from '@/features/settings/lib/shortcuts-store';

/**
 * Command registry — typed map of commands for the command palette.
 *
 * Commands register themselves via `registerCommand(def)` (usually from feature
 * modules). The CommandPalette component reads the registry to render search
 * results and dispatch `run(ctx)` when the user picks an item.
 */

export type CommandContext = {
  closePalette: () => void;
};

export type CommandDef = {
  id: string;
  label: string;
  /** Extra search terms beyond the label. */
  keywords?: string;
  /** Section heading in the palette. */
  group: string;
  /** Optional display for a fixed keyboard shortcut. */
  shortcut?: string;
  /** The Settings → Shortcuts action that runs this command; its live binding is shown. */
  shortcutAction?: ActionId;
  description?: string;
  icon?: LucideIcon;
  /** Evaluate when the palette opens; unavailable actions are not advertised. */
  when?: () => boolean;
  /** Execute — receives a context that can close the palette. */
  run: (ctx: CommandContext) => unknown;
};

const commands = new Map<string, CommandDef>();
const listeners = new Set<() => void>();
// Cached snapshot — `useSyncExternalStore` requires reference stability
// between calls when the underlying data hasn't changed.
let snapshot: CommandDef[] = [];

function refreshSnapshot(): void {
  snapshot = Array.from(commands.values());
  for (const cb of listeners) cb();
}

export function registerCommand(def: CommandDef): () => void {
  commands.set(def.id, def);
  refreshSnapshot();
  return () => {
    if (commands.get(def.id) !== def) return;
    commands.delete(def.id);
    refreshSnapshot();
  };
}

export function getAllCommands(): CommandDef[] {
  return snapshot;
}

export function subscribeCommands(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** Tiny fuzzy match — score by substring order. */
export function scoreCommand(q: string, def: CommandDef): number {
  const query = q.trim().toLowerCase();
  if (!query) return 1;
  const haystack = `${def.label} ${def.keywords ?? ''} ${def.group}`.toLowerCase();
  if (haystack.includes(query)) return 10;
  // character-in-order score
  let pos = 0;
  let score = 0;
  for (const ch of query) {
    const found = haystack.indexOf(ch, pos);
    if (found < 0) return 0;
    score += 1;
    pos = found + 1;
  }
  return score / query.length;
}
