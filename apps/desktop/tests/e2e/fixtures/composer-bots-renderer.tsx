import type {} from "./bots-test-globals";
import React, { useRef, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { I18nextProvider } from 'react-i18next';
import i18next from 'i18next';
import chat from '../../../../../packages/localization/renderer/en/chat.json';
import {
  ComposerEditor,
  type ComposerEditorHandle,
} from '../../../src/renderer/src/features/chat/composer/ComposerEditor';
import '../../../src/renderer/src/globals.css';
import { setAppearanceMode } from '../../../src/renderer/src/lib/theme/store';

await i18next.init({
  lng: 'en',
  resources: { en: { chat } },
  defaultNS: 'chat',
  interpolation: { escapeValue: false },
});
const bots = [
  {
    id: 'iron',
    name: 'IRON',
    description: 'Diagnoses infrastructure and job failures.',
  },
  {
    id: 'helper',
    name: 'Platform helper',
    description: 'Answers platform questions.',
  },
];
const query = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
function App() {
  const ref = useRef<ComposerEditorHandle>(null);
  const [initial, setInitial] = useState('');
  const [version, setVersion] = useState(0);
  const [submitted, setSubmitted] = useState('');
  const [available, setAvailable] = useState(true);
  useLayoutEffect(() => { Object.assign(window, {
    botComposerTest: {
      setDark: (dark: boolean) => setAppearanceMode(dark ? 'dark' : 'light'),
      text: () => ref.current?.getText(),
      clear: () => ref.current?.clear(),
      setAvailable,
    },
  }); }, []);
  return (
    <main className="flex min-h-screen items-end bg-background p-8 text-foreground">
      <section className="mx-auto w-full max-w-2xl">
        <output data-submitted>{submitted}</output>
        <button
          onClick={() => {
            setInitial(ref.current?.getSerializedDraft() ?? '');
            setVersion((value) => value + 1);
          }}
        >
          Restore draft
        </button>
        <div
          className="mt-4 rounded-2xl border border-border bg-card p-3"
          data-composer-drawer-host
        >
          <div data-composer-drawer-slot className="relative" />
          <ComposerEditor
            key={version}
            ref={ref}
            placeholder="Message Cairnly"
            bots={available ? bots : []}
            initialText={initial}
            skills={[]}
            commands={[]}
            workspaceId={null}
            updatePreferences={() => {}}
            onSubmit={(text) => {
              setSubmitted(text);
              ref.current?.clear();
              return true;
            }}
          />
        </div>
      </section>
    </main>
  );
}
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={query}>
    <I18nextProvider i18n={i18next}>
      <App />
    </I18nextProvider>
  </QueryClientProvider>,
);
