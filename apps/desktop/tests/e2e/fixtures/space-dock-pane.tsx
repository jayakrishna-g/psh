import React, { useEffect, useLayoutEffect, useState } from 'react';
import { DockviewReact, type DockviewApi, type IDockviewPanelProps } from 'dockview';
import { ConversationVisibilityProvider, useConversationVisible } from '../../../src/renderer/src/chat-dock/conversation-visibility';
import { registerBrowserSurface } from '../../../src/renderer/src/features/browser/lib/register-browser-surface';
import { SurfaceDockviewPanel } from '../../../src/renderer/src/chat-dock/surface-component-registry';
import { setMiniDockApi } from '../../../src/renderer/src/chat-dock/dock-actions';
import { observeMiniDockSnapshot, reportMiniDockDetached } from '../../../src/renderer/src/chat-dock/surface-observation-reporter';
import { TerminalSession } from '../../../src/renderer/src/features/terminal/components/TerminalSession';
import '@xterm/xterm/css/xterm.css';

registerBrowserSurface();
const components = { 'tool-browser': SurfaceDockviewPanel };
export function PaneWorkbench({ paneId, workspaceId, chatId }: { paneId: string; workspaceId: string; chatId: string }) {
  const [api, setApi] = useState<DockviewApi | null>(null);
  useLayoutEffect(() => {
    if (!api) return;
    setMiniDockApi(paneId, api);
    const report = () => observeMiniDockSnapshot(paneId, api, { paneId, workspaceId, chatId });
    const subscription = api.onDidLayoutChange(report);
    report();
    return () => { subscription.dispose(); setMiniDockApi(paneId, null); reportMiniDockDetached(paneId, { workspaceId, chatId }); };
  }, [api, paneId, workspaceId, chatId]);
  return <div style={{ height: 140 }}><DockviewReact components={components} onReady={({ api }) => {
    api.addPanel({ id: `browser:${paneId}`, component: 'tool-browser', params: { paneId, workspaceId, chatId } });
    setApi(api);
  }} /></div>;
}

// Only the expensive chat/runtime body is replaced. Dockview, outer ownership,
// visibility propagation and native-surface geometry are production components.
function Body({ paneId, workspaceId, chatId }: { paneId: string; workspaceId: string; chatId: string }) {
  const visible = useConversationVisible();
  const [draft, setDraft] = useState('');
  useEffect(() => {
    (window as any).dockTest.mounts.push(paneId);
    return () => { (window as any).dockTest.unmounts.push(paneId); };
  }, [paneId]);
  return <div data-pane={paneId} data-workspace={workspaceId} data-chat={chatId} data-visible={visible} style={{ height: '100%', position: 'relative' }}>
    <input aria-label={`Draft ${chatId}`} value={draft} onChange={event => setDraft(event.target.value)} />
    <PaneWorkbench paneId={paneId} workspaceId={workspaceId} chatId={chatId} />
    <div style={{ height: 220 }}><TerminalSession ptyId={paneId} target={{ type: 'local', cwd: `/fixture/${workspaceId}` }} workspaceId={workspaceId} /></div>
  </div>;
}

export function ChatPanel(props: IDockviewPanelProps) {
  return <ConversationVisibilityProvider api={props.api}><Body {...props.params} /></ConversationVisibilityProvider>;
}
