export const COMMAND_PALETTE_OPEN_EVENT = 'cairnly-command-palette:open';

export type CommandPaletteOpenRequest = {
  query?: string;
  /** Close it instead when it is already open on the same query, as its shortcut does. */
  toggle?: boolean;
};

export function requestCommandPaletteOpen(query = '', options: Omit<CommandPaletteOpenRequest, 'query'> = {}): void {
  window.dispatchEvent(
    new CustomEvent<CommandPaletteOpenRequest>(COMMAND_PALETTE_OPEN_EVENT, { detail: { query, ...options } }),
  );
}
