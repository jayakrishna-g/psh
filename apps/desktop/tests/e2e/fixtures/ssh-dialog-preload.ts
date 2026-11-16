import { contextBridge, ipcRenderer } from 'electron';
import '../../../src/preload/index';

const port = Number(process.argv.find((value) => value.startsWith('--ssh-fixture-port='))?.split('=')[1]);
contextBridge.exposeInMainWorld('sshDialogTest', {
  host: {
    id: 'fixture-host', host: '127.0.0.1', user: 'fixture', port,
    label: 'SSH authentication fixture', status: 'unreachable', workspaceIds: [],
    failure: { interactiveAuthRequired: true, kind: 'network', code: 'bootstrap_check_failed', phase: 'check', retryable: true },
  },
  connect: () => ipcRenderer.invoke('test-host-connect'),
});
