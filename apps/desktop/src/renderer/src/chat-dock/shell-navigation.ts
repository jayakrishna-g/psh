import type { PtySessionInfo } from '@shared/terminal-types';

export function terminalPtyId(paneId: string, panelId: string): string {
  return `pty:${paneId}:${panelId}`;
}

export type TerminalTab = { panelId: string; ptyId: string; name: string };
export type TerminalNavigationEntry = TerminalTab & {
  session?: PtySessionInfo;
};

/** Current workbench tabs plus user shells left running after their tab closed. */
export function terminalNavigationEntries(
  tabs: TerminalTab[],
  sessions: PtySessionInfo[],
  workspaceId: string,
): TerminalNavigationEntry[] {
  const workspaceSessions = sessions.filter(
    (item) => item.workspaceId === workspaceId,
  );
  const byId = new Map(workspaceSessions.map((item) => [item.id, item]));
  const openIds = new Set(tabs.map((tab) => tab.ptyId));
  return [
    ...tabs.map((tab) => ({ ...tab, session: byId.get(tab.ptyId) })),
    ...workspaceSessions
      .filter(
        (session) =>
          session.id.startsWith('pty:') &&
          session.lifetime === 'workspace' &&
          !session.attached &&
          !openIds.has(session.id),
      )
      .map((session) => ({
        panelId: '',
        ptyId: session.id,
        name: session.name,
        session,
      })),
  ];
}
