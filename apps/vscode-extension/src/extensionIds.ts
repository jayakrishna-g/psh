export type CairnlyCommandKey =
  | 'focusSidebar'
  | 'askCairnly'
  | 'explainSelection'
  | 'fixThis'
  | 'login'
  | 'newChat'
  | 'restartRuntime'
  | 'summarizeFile'
  | 'writeTests';

export type CairnlyExtensionIds = {
  commandPrefix: string;
  titlePrefix: string;
  outputChannel: string;
  viewContainerId: string;
  sidebarViewType: string;
  runtimePanelViewType: string;
  mcpAppPanelViewType: string;
  commands: Record<CairnlyCommandKey, string>;
};

const COMMAND_KEYS: CairnlyCommandKey[] = [
  'focusSidebar',
  'askCairnly',
  'explainSelection',
  'fixThis',
  'login',
  'newChat',
  'restartRuntime',
  'summarizeFile',
  'writeTests',
];

export function cairnlyExtensionIdsForVariant(
  variantName: string | null | undefined,
  packageName?: string | null,
): CairnlyExtensionIds {
  const isNightly = variantName === 'nightly' || packageName === 'cairnly-vscode-extension-nightly';
  const isBeta = variantName === 'beta' || packageName === 'cairnly-vscode-extension-beta';
  const commandPrefix = isNightly ? 'cairnlyNightly' : isBeta ? 'cairnlyBeta' : 'cairnly';
  const title = isNightly ? 'Cairnly Nightly' : isBeta ? 'Cairnly Beta' : 'Cairnly';
  const commands = Object.fromEntries(
    COMMAND_KEYS.map((key) => [key, `${commandPrefix}.${key}`]),
  ) as Record<CairnlyCommandKey, string>;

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
