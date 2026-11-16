import type { WebviewToHostMessage } from '../../shared/protocol';
import { initVsCodeApi } from './store';

type VsCodeApi = ReturnType<typeof acquireVsCodeApi>;

let vscodeApi: VsCodeApi | null = null;

export function getVsCodeApi(): VsCodeApi {
  if (!vscodeApi) {
    vscodeApi = acquireVsCodeApi();
    initVsCodeApi(vscodeApi);
  }
  return vscodeApi;
}

export function postHostMessage(message: WebviewToHostMessage): void {
  getVsCodeApi().postMessage(message);
}
