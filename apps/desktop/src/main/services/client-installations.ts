import { variant } from 'cairnly-runtime-bindings/node';
import type {
  ClientInstallation,
  ClientInstallationId,
  ClientInstallationInstallResult,
} from '../../shared/client-installations-types.js';
import { createExtensionContext } from './onboarding/services/extensions/orchestrator.js';
import { vscodeExtension } from './onboarding/services/extensions/vscode-extension.js';
import { cairnlyCliExtension } from './onboarding/services/extensions/cairnly-cli.js';
import type {
  ExtensionDetectResult,
  ExtensionProvider,
} from './onboarding/services/extensions/types.js';

const PROVIDERS: Record<ClientInstallationId, ExtensionProvider> = {
  'cairnly-cli': cairnlyCliExtension,
  'vscode-extension': vscodeExtension,
};

const INSTALLATION_ORDER: ClientInstallationId[] = ['cairnly-cli', 'vscode-extension'];

function companionClientsSupported(): boolean {
  return variant.variant !== 'nightly' && variant.electronUpdateChannel !== 'nightly';
}

function providerContext() {
  return createExtensionContext();
}

function toClientInstallation(result: ExtensionDetectResult): ClientInstallation {
  return {
    id: result.id as ClientInstallationId,
    label: result.label,
    status: result.status,
    version: result.version,
    detail: result.detail,
    installCommand: result.installCommand,
    canInstall: result.canInstall,
    installBlockedReason: result.installBlockedReason ?? null,
    metadata: result.meta ?? {},
  };
}

async function detectProvider(id: ClientInstallationId): Promise<ClientInstallation> {
  const provider = PROVIDERS[id];
  try {
    return toClientInstallation(await provider.detect(providerContext()));
  } catch (error) {
    return {
      id,
      label: provider.label,
      status: 'unavailable',
      version: null,
      detail: 'Status check failed.',
      installCommand: null,
      canInstall: false,
      installBlockedReason: error instanceof Error ? error.message : String(error),
      metadata: {},
    };
  }
}

export function listClientInstallations(): Promise<ClientInstallation[]> {
  return companionClientsSupported()
    ? Promise.all(INSTALLATION_ORDER.map((id) => detectProvider(id)))
    : Promise.resolve([]);
}

export async function installClientInstallation(
  id: ClientInstallationId,
): Promise<ClientInstallationInstallResult> {
  if (!companionClientsSupported()) {
    return { ok: false, message: 'Companion clients are not published for Nightly.', installation: null };
  }
  const provider = PROVIDERS[id];
  if (!provider) {
    return { ok: false, message: `Unknown installation "${id}".`, installation: null };
  }

  const result = await provider.install(providerContext());
  return {
    ...result,
    installation: await detectProvider(id),
  };
}
