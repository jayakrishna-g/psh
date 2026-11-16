export type ZodCommandKey =
  | 'focusSidebar'
  | 'askZod'
  | 'explainSelection'
  | 'fixThis'
  | 'login'
  | 'newChat'
  | 'restartRuntime'
  | 'summarizeFile'
  | 'writeTests';

export type ZodExtensionIds = {
  commandPrefix: string;
  titlePrefix: string;
  outputChannel: string;
  viewContainerId: string;
  sidebarViewType: string;
  runtimePanelViewType: string;
  mcpAppPanelViewType: string;
  commands: Record<ZodCommandKey, string>;
};

const COMMAND_KEYS: ZodCommandKey[] = [
  'focusSidebar',
  'askZod',
  'explainSelection',
  'fixThis',
  'login',
  'newChat',
  'restartRuntime',
  'summarizeFile',
  'writeTests',
];

export function zodExtensionIdsForVariant(
  variantName: string | null | undefined,
  packageName?: string | null,
): ZodExtensionIds {
  const isNightly = variantName === 'nightly' || packageName === 'zod-vscode-extension-nightly';
  const isBeta = variantName === 'beta' || packageName === 'zod-vscode-extension-beta';
  const commandPrefix = isNightly ? 'zodNightly' : isBeta ? 'zodBeta' : 'zod';
  const title = isNightly ? 'Zod Nightly' : isBeta ? 'Zod Beta' : 'Zod';
  const commands = Object.fromEntries(
    COMMAND_KEYS.map((key) => [key, `${commandPrefix}.${key}`]),
  ) as Record<ZodCommandKey, string>;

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
