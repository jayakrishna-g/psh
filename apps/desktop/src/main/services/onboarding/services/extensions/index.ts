export type {
  ExtensionProvider,
  ExtensionContext,
  ExtensionDetectResult,
  ExtensionInstallResult,
  ExtensionLoginResult,
  ExtensionLoginStatus,
  ExtensionStatus,
} from './types.js';

export {
  ExtensionOrchestrator,
  createExtensionContext,
  type ExtensionOverview,
  type ExtensionOrchestrationResult,
} from './orchestrator.js';

export { cairnlyCliExtension } from './cairnly-cli.js';
export { vscodeExtension } from './vscode-extension.js';
export { gitlabExtension } from './gitlab.js';
