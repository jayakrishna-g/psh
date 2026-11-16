import React, { useCallback, useEffect, useState } from 'react';

import type { HostToWebviewMessage, WebviewToHostMessage } from '../../shared/protocol';
import { RuntimeSidePanel } from './components/runtime/RuntimeSidePanel';
import { ErrorBoundary } from './components/ErrorBoundary';
import { isRuntimePanelTab, type RuntimePanelTab } from './runtimePanel';
import { restorePersistedState, useViewState, useViewStore } from './store';
import { getVsCodeApi, postHostMessage } from './webviewHost';

function postMessage(message: WebviewToHostMessage): void {
  postHostMessage(message);
}

type RuntimePanelAppProps = {
  initialTab: RuntimePanelTab;
};

export function RuntimePanelApp({ initialTab }: RuntimePanelAppProps) {
  const view = useViewState();
  const applyHostMessage = useViewStore((state) => state.applyHostMessage);
  const [tab, setTab] = useState<RuntimePanelTab>(initialTab);

  useEffect(() => {
    getVsCodeApi();
    restorePersistedState();

    const handleMessage = (event: MessageEvent<HostToWebviewMessage>) => {
      const message = event.data;
      if (message.type === 'selectRuntimePanelTab') {
        if (isRuntimePanelTab(message.tab)) {
          setTab(message.tab);
        }
        return;
      }
      applyHostMessage(message);
    };

    window.addEventListener('message', handleMessage);
    postMessage({ type: 'ready' });
    return () => {
      window.removeEventListener('message', handleMessage);
    };
  }, [applyHostMessage]);

  const submitRuntimeCommand = useCallback((prompt: string) => {
    postMessage({ type: 'submitPrompt', prompt });
  }, []);

  const selectTab = useCallback((nextTab: RuntimePanelTab) => {
    setTab(nextTab);
    postMessage({ type: 'openRuntimeView', tab: nextTab });
  }, []);

  return (
    <div className="vscode-default-font flex h-screen min-h-0 flex-col overflow-hidden bg-[var(--vscode-editor-background)]">
      <ErrorBoundary onPostMessage={postMessage}>
        <RuntimeSidePanel
          tab={tab}
          presentation="editor"
          runtimeUrl={view.runtimeUrl}
          workspaceId={view.activeWorkspaceId}
          workspacePath={view.workspacePath}
          chatId={view.activeChatId}
          chatExtra={view.chat?.extra ?? null}
          subAgentTasks={view.subAgentTasks}
          onRuntimeCommand={submitRuntimeCommand}
          onTabChange={selectTab}
          onClose={() => undefined}
        />
      </ErrorBoundary>
    </div>
  );
}
