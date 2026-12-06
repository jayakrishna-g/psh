import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ConversationSurfaceVisibility } from '../../../src/renderer/src/chat-dock/conversation-visibility';
import { ChatBottomSheet } from '../../../src/renderer/src/features/chat/components/chat-shell/bottom-sheet';

const escapes: string[] = [];

function Pane({ id, visible }: { id: string; visible: boolean }) {
  const [open, setOpen] = useState(true);
  return <section data-pane={id} hidden={!visible}>
    <ConversationSurfaceVisibility visible={visible}>
      <textarea aria-label={`Composer ${id}`} className="cairnly-chat-composer-input" />
      <button type="button" onClick={() => setOpen(true)}>Open {id}</button>
      <ChatBottomSheet open={open} ariaLabel={`Sheet ${id}`} onEscape={() => { escapes.push(id); setOpen(false); }}>
        <button type="button">Action {id}</button>
      </ChatBottomSheet>
    </ConversationSurfaceVisibility>
  </section>;
}

function App() {
  const [firstVisible, setFirstVisible] = useState(false);
  Object.assign(window, { sheetTest: { escapes, firstVisible: setFirstVisible } });
  return <><Pane id="first" visible={firstVisible} /><Pane id="second" visible /></>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
