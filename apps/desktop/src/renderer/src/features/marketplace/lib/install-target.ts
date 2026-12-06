import { runtimeJson } from 'cairnly-runtime-bindings/api';
import {
  catalogMetricTarget,
  catalogMcpInstallKey,
  type CatalogMcpItem,
  type CatalogSkillItem,
  type McpInstallArgument,
  type McpInstallTemplate,
} from './catalog';

export type InstallDestination = 'workspace' | 'global';

/** A skill install downloads and verifies the whole skill before replying;
 * large community skills take well over the 30 s request default. */
export const SKILL_INSTALL_TIMEOUT_MS = 120_000;

export type InstallTarget =
  /** ``update``: replace the copy already installed in that location. */
  | {
      kind: 'skill';
      item: CatalogSkillItem;
      update?: InstallDestination;
      /** Replace a same-named copy no skill owns (installed before reviewed installs). */
      replaceUnowned?: boolean;
      /** Locations where another skill's lock entry owns the folder name: not offered. */
      takenScopes?: InstallDestination[];
    }
  | { kind: 'mcp-server'; item: CatalogMcpItem };

export type InstallMutationMessages = {
  runtimeNotConnected: string;
  noActiveWorkspace: string;
  missingInstallReference: string;
  runtimeManagedMcpServer: string;
  mcpConfigurationRequired: string;
};

export type McpInstallValues = Record<string, string>;

type McpConfigEntry = {
  command?: string;
  args: string[];
  env: Record<string, string>;
  url?: string;
};

function skillFolderName(item: CatalogSkillItem): string {
  if (item.reviewed) return item.reviewed.install_name;
  const fromId = item.item_id.split('/').pop()?.split('@').pop() ?? item.display_name;
  const slug = (fromId || item.display_name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || item.id.replace(/[^a-z0-9]+/g, '-');
}

function communityMcpMetricIdentity(item: CatalogMcpItem) {
  const target = catalogMetricTarget(item);
  if (target?.source !== 'mcp-registry') return {};
  return {
    catalog_resource_id: target.resource_id,
    catalog_source: target.source,
    catalog_metadata: target.metadata,
  };
}

function resolveTemplate(template: McpInstallTemplate, values: McpInstallValues): string | null {
  let resolved = template.template;
  for (const [token, fieldId] of Object.entries(template.field_bindings)) {
    const value = values[fieldId];
    if (value == null || value.trim() === '') return null;
    resolved = resolved.replaceAll(`{${token}}`, value);
  }
  return resolved;
}

function resolveArgument(argument: McpInstallArgument, values: McpInstallValues): string[] {
  const value = resolveTemplate(argument, values);
  if (value == null || value === '') return [];
  if (argument.type === 'named' && argument.name) return [`${argument.name}=${value}`];
  return [value];
}

export function resolveMcpInstallEntry(
  item: CatalogMcpItem,
  values: McpInstallValues,
  requiredMessage: string,
): McpConfigEntry {
  const recipe = item.install_recipe;
  if (!recipe) {
    return {
      command: item.command ?? undefined,
      args: item.args ?? [],
      env: item.env ?? {},
      url: item.url ?? undefined,
    };
  }

  const missing = recipe.fields
    .filter((field) => field.required && !(values[field.id] ?? '').trim())
    .map((field) => field.label);
  if (missing.length > 0) {
    throw new Error(`${requiredMessage}: ${missing.join(', ')}`);
  }

  if (recipe.kind === 'remote') {
    const url = resolveTemplate(recipe.url, values);
    if (!url || /\{[^{}]+\}/.test(url)) {
      throw new Error(`${requiredMessage}: URL`);
    }
    return { args: [], env: {}, url };
  }

  const runtimeArguments = recipe.runtime_arguments.flatMap((argument) => resolveArgument(argument, values));
  const packageArguments = recipe.package_arguments.flatMap((argument) => resolveArgument(argument, values));
  const env = { ...(item.env ?? {}) };
  for (const variable of recipe.environment) {
    const value = resolveTemplate(variable, values);
    if (value != null && value !== '') env[variable.name] = value;
  }
  return {
    command: recipe.command,
    args: [...runtimeArguments, recipe.package, ...packageArguments],
    env,
  };
}

export async function installMarketplaceTarget({
  runtimeUrl,
  workspaceId,
  workspaceRoot,
  messages,
  target,
  destination,
  mcpValues = {},
}: {
  runtimeUrl: string | null;
  workspaceId: string | null;
  workspaceRoot: string | null;
  messages: InstallMutationMessages;
  target: InstallTarget;
  destination: InstallDestination;
  mcpValues?: McpInstallValues;
}) {
  if (!runtimeUrl) throw new Error(messages.runtimeNotConnected);
  if (destination === 'workspace' && !workspaceRoot) {
    throw new Error(messages.noActiveWorkspace);
  }

  if (target.kind === 'skill') {
    const item = target.item;
    if (!item.installable) {
      throw new Error(messages.missingInstallReference);
    }
    return runtimeJson(runtimeUrl, '/api/skills/install', {
      method: 'POST',
      timeout: SKILL_INSTALL_TIMEOUT_MS,
      body: {
        // Reviewed skills install at their approved revision, verified byte
        // for byte; the runtime resolves them by skill_id.
        ...(item.reviewed
          ? { skill_id: item.reviewed.skill_id, ...(target.replaceUnowned ? { replace_unowned: true } : {}) }
          : { source: item.source, item_id: item.item_id }),
        display_name: skillFolderName(item),
        target: destination,
        ...(destination === 'workspace' ? { workspace_id: workspaceId, workspace_root: workspaceRoot } : {}),
      },
    });
  }

  const item = target.item;
  if (item.runtime_managed || item.readonly || item.enabled_by_default) {
    throw new Error(messages.runtimeManagedMcpServer);
  }
  const alias = catalogMcpInstallKey(item);
  const entry = resolveMcpInstallEntry(item, mcpValues, messages.mcpConfigurationRequired);
  const body = {
    alias,
    entry,
    ...communityMcpMetricIdentity(item),
  };
  const path = destination === 'global'
    ? '/api/mcp/config/global/servers'
    : `/api/mcp/config/servers?workspace_root=${encodeURIComponent(workspaceRoot!)}`;
  return runtimeJson(runtimeUrl, path, { method: 'POST', body });
}
