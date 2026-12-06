export type PshCommandKey =
  | 'focusSidebar'
  | 'askPsh'
  | 'explainSelection'
  | 'fixThis'
  | 'login'
  | 'newChat'
  | 'restartRuntime'
  | 'summarizeFile'
  | 'writeTests';

export type PshExtensionIds = {
  commandPrefix: string;
  titlePrefix: string;
  outputChannel: string;
  viewContainerId: string;
  sidebarViewType: string;
  runtimePanelViewType: string;
  mcpAppPanelViewType: string;
  commands: Record<PshCommandKey, string>;
};

const COMMAND_KEYS: PshCommandKey[] = [
  'focusSidebar',
  'askPsh',
  'explainSelection',
  'fixThis',
  'login',
  'newChat',
  'restartRuntime',
  'summarizeFile',
  'writeTests',
];

export function pshExtensionIdsForVariant(
  variantName: string | null | undefined,
  packageName?: string | null,
): PshExtensionIds {
  const isNightly = variantName === 'nightly' || packageName === 'psh-vscode-extension-nightly';
  const isBeta = variantName === 'beta' || packageName === 'psh-vscode-extension-beta';
  const commandPrefix = isNightly ? 'pshNightly' : isBeta ? 'pshBeta' : 'psh';
  const title = isNightly ? 'psh Nightly' : isBeta ? 'psh Beta' : 'psh';
  const commands = Object.fromEntries(
    COMMAND_KEYS.map((key) => [key, `${commandPrefix}.${key}`]),
  ) as Record<PshCommandKey, string>;

  return {
    commandPrefix,
    titlePrefix: title,
    outputChannel: title,
    viewContainerId: commandPrefix,
    sidebarViewType: `${commandPrefix}.sidebar`,
    runtimePanelViewType: `${commandPrefix}.runtimeView`,
    mcpAppPanelViewType: `${commandPrefix}.mcpApp`,
    commands,
  };
}
