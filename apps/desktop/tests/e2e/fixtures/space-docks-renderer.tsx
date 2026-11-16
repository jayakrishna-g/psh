import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider, useRouterState } from '@tanstack/react-router';
import { SpaceChatDocks } from '../../../src/renderer/src/chat-dock/SpaceChatDocks';
import { getActivePaneId, getChatDockApi, splitChatPanel, closeChatPanel } from '../../../src/renderer/src/chat-dock/dock-actions';
import { executeDockControlCommand } from '../../../src/renderer/src/chat-dock/surface-command-listener';
import { observeRootDockSnapshot } from '../../../src/renderer/src/chat-dock/surface-observation-reporter';
import { PaneWorkbench } from './space-dock-pane';
import { getActiveTerminalController } from '../../../src/renderer/src/features/terminal/lib/terminal-actions';
import '../../../src/renderer/src/globals.css';

const observations: any[] = [];
Object.assign(window, {
  dockTest: { mounts: [], unmounts: [], detached: [], bounds: {}, destroyed: [], observations, ptyCreates: [], ptyCloses: [],
    split: splitChatPanel, close: closeChatPanel,
    panes: () => getChatDockApi()?.panels.map(panel => ({ id: panel.id, ...panel.params })) ?? [],
    href: () => router.state.location.href,
    navigate: (href: string) => router.navigate({ href }),
    activeTerminal: () => getActiveTerminalController()?.id ?? null,
    activePane: getActivePaneId, command: executeDockControlCommand, report: observeRootDockSnapshot,
  },
  electronAPI: {
    sendDockObservationEvent: (event: any) => observations.push(event),
    chatBrowserDestroyPane: async ({ paneId }: { paneId: string }) => { (window as any).dockTest.destroyed.push(paneId); },
    ptyCreate: async (id: string, opts: any) => {
      (window as any).dockTest.ptyCreates.push({ id, workspaceId: opts.workspaceId });
      return { ok: true, session: { id, name: id, target: opts, lifetime: 'pane', status: 'running', workspaceId: opts.workspaceId, cols: opts.cols, rows: opts.rows }, replay: '' };
    },
    ptyKill: (id: string) => { (window as any).dockTest.ptyCloses.push(id); },
    ptyDetach: async (id: string) => { (window as any).dockTest.ptyCloses.push(id); },
    ptyResize() {}, ptyWrite() {},
    onPtyData: () => () => {}, onPtyExit: () => () => {}, onPtyStatus: () => () => {},
  },
});

function App() {
  const pathname = useRouterState({ select: state => state.location.pathname });
  const [spaceId, setSpaceId] = useState('local');
  const [account, setAccount] = useState('alice');
  const [transient, setTransient] = useState(false);
  const [spaces, setSpaces] = useState([{ id: 'local', workspaceIds: ['local-project'] }, { id: 'remote', workspaceIds: ['remote-project'] }]);
  Object.assign((window as any).dockTest, { setSpace: setSpaceId, setAccount, setSpaces, setTransient });
  return <div style={{ height: '100vh', width: '100vw' }}>
    <SpaceChatDocks key={account} spaces={spaces} activeSpaceId={spaceId} visible={pathname.includes('/chat/')} />
    {!pathname.includes('/chat/') && <div data-settings>Settings</div>}
    {transient && <PaneWorkbench paneId="new-chat:draft" workspaceId="local-project" chatId="draft" />}
  </div>;
}
const root = createRootRoute({ component: App });
const app = createRoute({ getParentRoute: () => root, id: '_app' });
const chat = createRoute({ getParentRoute: () => app, path: 'workspace/$workspaceId/chat/$chatId' });
const settings = createRoute({ getParentRoute: () => app, path: 'settings' });
const router = createRouter({ routeTree: root.addChildren([app.addChildren([chat, settings])]), history: createMemoryHistory({ initialEntries: ['/workspace/local-project/chat/local-one'] }) });
createRoot(document.getElementById('root')!).render(<React.StrictMode><RouterProvider router={router} /></React.StrictMode>);
