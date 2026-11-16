import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import { SshHostAuthenticationDialog } from '../../../src/renderer/src/features/workspace/components/SshHostAuthenticationDialog';
import type { RemoteHostWithStatus } from '../../../src/preload/api';
import workspace from '../../../../../packages/localization/renderer/en/workspace.json';
import common from '../../../../../packages/localization/renderer/en/common.json';
import '../../../src/renderer/src/globals.css';
import '@xterm/xterm/css/xterm.css';

const fixture = (window as any).sshDialogTest;
void i18next.use(initReactI18next).init({
  lng: 'en', resources: { en: { workspace, common } }, initImmediate: false,
});

function Scenario() {
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState<RemoteHostWithStatus>(fixture.host);
  const [result, setResult] = useState('');
  Object.assign(window, {
    sshDialogScenario: {
      open: () => { setResult(''); setOpen(true); },
      close: () => setOpen(false),
      updateHost: () => setHost((current) => ({ ...current })),
    },
  });
  return <>
    <output id="result">{result}</output>
    <SshHostAuthenticationDialog host={host} open={open} onOpenChange={setOpen}
      onConnect={async () => setResult(await fixture.connect())} />
  </>;
}

createRoot(document.getElementById('root')!).render(<React.StrictMode><Scenario /></React.StrictMode>);
