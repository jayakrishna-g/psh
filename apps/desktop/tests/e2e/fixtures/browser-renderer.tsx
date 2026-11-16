import { applyMode, initTheme } from '../../../src/renderer/src/lib/themes';
import chineseTranslations from '../../../../../packages/localization/renderer/zh-CN/chat.json';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { BrowserPanel } from '../../../src/renderer/src/features/browser/components/BrowserPanel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import translations from '../../../../../packages/localization/renderer/en/chat.json';
import '../../../src/renderer/src/globals.css';

void i18next.use(initReactI18next).init({
  lng: 'en',
  resources: {
    en: { chat: translations },
    'zh-CN': { chat: chineseTranslations },
  },
  initImmediate: false,
});
(window as any).fixtureSetMode = (mode: 'light' | 'dark') => {
  applyMode(mode);
};
(window as any).fixtureSetLanguage = (lang: string) => {
  void i18next.changeLanguage(lang);
};
const initialUrl = new URL(location.href).searchParams.get('page')!;
initTheme();
function Fixture() {
  const [mounted, setMounted] = useState(true);
  const [visible, setVisible] = useState(true);
  (window as any).fixtureSetBrowserMounted = setMounted;
  (window as any).fixtureSetBrowserVisible = setVisible;
  const [tab, setTab] = useState<{
    browserId: string;
    surfaceId: string;
    url: string;
    chatId?: string;
  }>({
    browserId: 'fixture-browser',
    surfaceId: 'fixture-surface',
    url: initialUrl,
  });
  (window as any).fixtureOpenBrowser = setTab;
  // Stacked like the app: the dock wraps every panel in an isolated z-index 1
  // box, so nothing rendered in place can rise above that.
  return mounted ? (
    <div style={{ position: 'relative', zIndex: 1, isolation: 'isolate', height: '100%' }}>
    <BrowserPanel
      key={tab.browserId}
      browserId={tab.browserId}
      surfaceId={tab.surfaceId}
      paneId="fixture-pane"
      workspaceId="fixture-workspace"
      chatId={tab.chatId ?? 'fixture-chat'}
      initialUrl={tab.url}
      surfaceVisible={visible}
    />
    </div>
  ) : null;
}
const root = createRoot(document.getElementById('root')!);
const queryClient = new QueryClient();
const render = (children: React.ReactNode) =>
  root.render(
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
  );
// The unavailable journey is a shell without the desktop preload. Bootstrap
// desktop providers only in the journeys that have their host IPC contract.
if ((window as any).electronAPI) {
  void Promise.all([
    import('../../../src/renderer/src/providers/space-provider'),
    import('../../../src/renderer/src/shell/AppChromeThemeBridge'),
    import('../../../src/renderer/src/lib/i18n'),
  ]).then(
    async ([
      { SpaceProvider },
      { AppChromeThemeBridge },
      { i18nReady, changeAppLanguage },
    ]) => {
      await i18nReady;
      (window as any).fixtureSetLanguage = changeAppLanguage;
      render(
        <SpaceProvider>
          <AppChromeThemeBridge />
          <Fixture />
        </SpaceProvider>,
      );
    },
  );
} else {
  render(<Fixture />);
}
