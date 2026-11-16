import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import '../../../src/renderer/src/globals.css';
import { CoordinatorAssignments } from '../../../src/renderer/src/features/manager/coordinator-assignments';
import { CoordinatorIntroDialog } from '../../../src/renderer/src/features/manager/coordinator-intro';
import chat from '../../../../../packages/localization/renderer/en/chat.json';
import common from '../../../../../packages/localization/renderer/en/common.json';

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
client.setQueryData(['manager-worker-status', undefined, 'coordinator-ui-user', ['worker-a']], { chats: [{
  chat_id: 'worker-a', workspace_id: 'project', title: 'Regression tests', workspace_root: '/project',
  state: 'idle', activity: 'working', queued_prompt_count: 0, background_running_count: 1,
  task_monitors: [{ listening: true, description: 'Run pytest', pending_event: null }],
}] });

function App() {
  const [latest, setLatest] = useState(true);
  const [introOpen, setIntroOpen] = useState(false);
  const [chatIds, setChatIds] = useState(['worker-a']);
  Object.assign(window, { coordinatorComponents: { setLatest, setIntroOpen, refreshChatIds: () => setChatIds([...chatIds]) } });
  return <main style={{ maxWidth: 560, margin: 24 }}>
    <CoordinatorAssignments chatIds={chatIds} latest={latest} />
    <button type="button" onClick={() => setIntroOpen(true)}>About Space Assistant</button>
    <CoordinatorIntroDialog open={introOpen} onOpenChange={setIntroOpen} />
  </main>;
}

void i18next.use(initReactI18next).init({ lng: 'en', resources: { en: { chat, common } } }).then(() => {
  createRoot(document.getElementById('root')!).render(<React.StrictMode><QueryClientProvider client={client}><App /></QueryClientProvider></React.StrictMode>);
});
