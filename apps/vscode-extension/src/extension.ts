import * as vscode from 'vscode';
import { configureRuntimeClientIdentity, variant } from 'cairnly-runtime-bindings/node';

import { cairnlyExtensionIdsForVariant } from './extensionIds.js';
import { CairnlySidebarProvider } from './provider.js';

export function activate(context: vscode.ExtensionContext): void {
  const packageName = typeof context.extension.packageJSON?.name === 'string'
    ? context.extension.packageJSON.name
    : null;
  const extensionIds = cairnlyExtensionIdsForVariant(variant.variant, packageName);
  configureRuntimeClientIdentity({
    name: 'vscode-extension',
    version: String(context.extension.packageJSON?.version || '0.1.0'),
    variant: variant.variant,
  });

  const outputChannel = vscode.window.createOutputChannel(extensionIds.outputChannel, { log: true });
  context.subscriptions.push(outputChannel);

  const provider = new CairnlySidebarProvider(context, outputChannel, extensionIds);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(extensionIds.sidebarViewType, provider, {
      webviewOptions: {
        retainContextWhenHidden: true,
      },
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      provider.handleWorkspaceContextChanged();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      provider.handleWorkspaceContextChanged();
    }),
    vscode.commands.registerCommand(extensionIds.commands.focusSidebar, async () => {
      await provider.focus();
    }),
    vscode.commands.registerCommand(extensionIds.commands.askCairnly, async () => {
      await provider.triggerAskCairnly();
    }),
    vscode.commands.registerCommand(extensionIds.commands.explainSelection, async () => {
      await provider.triggerExplainSelection();
    }),
    vscode.commands.registerCommand(extensionIds.commands.fixThis, async () => {
      await provider.triggerFixThis();
    }),
    vscode.commands.registerCommand(extensionIds.commands.writeTests, async () => {
      await provider.triggerWriteTests();
    }),
    vscode.commands.registerCommand(extensionIds.commands.summarizeFile, async () => {
      await provider.triggerSummarizeFile();
    }),
    vscode.commands.registerCommand(extensionIds.commands.login, async () => {
      await provider.triggerLogin();
    }),
    vscode.commands.registerCommand(extensionIds.commands.newChat, async () => {
      await provider.triggerNewChat();
    }),
    vscode.commands.registerCommand(extensionIds.commands.restartRuntime, async () => {
      await provider.triggerRestartRuntime();
    }),
  );
}

export function deactivate(): void {}
