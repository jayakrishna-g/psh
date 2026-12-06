import type {
  ScratchpadProviderAdapter,
  ScratchpadProviderAvailability,
  ScratchpadSelection,
} from 'cairnly-runtime-bindings/scratchpad';

export type RendererScratchpadProviderContext = {
  serverAvailability: readonly ScratchpadProviderAvailability[];
  disabledProviderIds: readonly string[];
  openLocalFilePicker(): void;
  openLocalFolderPicker(): Promise<string | null>;
  openConversationPicker(): void;
};

export type RendererScratchpadProviderAdapter = ScratchpadProviderAdapter<RendererScratchpadProviderContext>;

const EMPTY_SCRATCHPAD_PROVIDERS = Object.freeze([]) as readonly ScratchpadProviderAvailability[];

export function resolveScratchpadProviders(
  providers: readonly ScratchpadProviderAvailability[] | undefined,
): readonly ScratchpadProviderAvailability[] {
  return providers ?? EMPTY_SCRATCHPAD_PROVIDERS;
}

const adapters = new Map<string, RendererScratchpadProviderAdapter>();

export function registerRendererScratchpadProvider(
  adapter: RendererScratchpadProviderAdapter,
): () => void {
  const { id } = adapter.descriptor;
  if (adapters.has(id)) throw new Error(`Scratchpad provider "${id}" is already registered.`);
  adapters.set(id, adapter);
  return () => {
    if (adapters.get(id) === adapter) adapters.delete(id);
  };
}

export function listRendererScratchpadProviders(): readonly RendererScratchpadProviderAdapter[] {
  return [...adapters.values()];
}

/**
 * Open a provider and route its selections through one renderer-owned staging
 * boundary. Provider descriptors are enforced before any selection is staged,
 * preventing partial handling of an invalid adapter result.
 */
export async function openRendererScratchpadProvider(
  adapter: RendererScratchpadProviderAdapter,
  context: RendererScratchpadProviderContext,
  handleSelection: (selection: ScratchpadSelection) => void | Promise<void>,
): Promise<void> {
  const selections = await adapter.openPicker(context);
  if (!adapter.descriptor.supportsMultiple && selections.length > 1) {
    throw new Error(`Scratchpad provider "${adapter.descriptor.id}" only supports one selection.`);
  }
  const unsupported = selections.find(
    ({ scratchType }) => !adapter.descriptor.supportedTypes.includes(scratchType),
  );
  if (unsupported) {
    throw new Error(
      `Scratchpad provider "${adapter.descriptor.id}" returned unsupported type "${unsupported.scratchType}".`,
    );
  }
  for (const selection of selections) await handleSelection(selection);
}

function serverAvailability(
  context: RendererScratchpadProviderContext,
  adapter: RendererScratchpadProviderAdapter,
): ScratchpadProviderAvailability {
  return context.serverAvailability.find(({ providerId }) => providerId === adapter.descriptor.id) ?? {
    providerId: adapter.descriptor.id,
    label: adapter.descriptor.label,
    available: false,
    supportedTypes: adapter.descriptor.supportedTypes,
    reason: 'Provider unavailable',
  };
}

const localFileAdapter: RendererScratchpadProviderAdapter = {
  descriptor: {
    id: 'local',
    label: 'Local File',
    supportedTypes: ['file', 'paste'],
    supportsMultiple: true,
  },
  async availability(context) {
    return serverAvailability(context, localFileAdapter);
  },
  async openPicker(context): Promise<ScratchpadSelection[]> {
    context.openLocalFilePicker();
    return [];
  },
};

const localFolderAdapter: RendererScratchpadProviderAdapter = {
  descriptor: {
    id: 'local_folder',
    label: 'Local Folder',
    supportedTypes: ['folder'],
    supportsMultiple: false,
  },
  async availability(context) {
    if (context.disabledProviderIds.includes(localFolderAdapter.descriptor.id)) {
      return {
        providerId: localFolderAdapter.descriptor.id,
        label: localFolderAdapter.descriptor.label,
        available: false,
        supportedTypes: localFolderAdapter.descriptor.supportedTypes,
        reason: 'Local folders are unavailable for remote workspaces',
      };
    }
    return serverAvailability(context, localFolderAdapter);
  },
  async openPicker(context): Promise<ScratchpadSelection[]> {
    if (context.disabledProviderIds.includes(localFolderAdapter.descriptor.id)) {
      throw new Error('Local folders are unavailable for remote workspaces.');
    }
    const path = await context.openLocalFolderPicker();
    if (!path) return [];
    const displayName = path.replace(/\\/g, '/').split('/').filter(Boolean).at(-1) ?? path;
    return [{
      kind: 'local_path',
      scratchType: 'folder',
      path,
      displayName,
    }];
  },
};

const conversationAdapter: RendererScratchpadProviderAdapter = {
  descriptor: {
    id: 'conversation',
    label: 'Previous Conversation',
    supportedTypes: ['conversation'],
    supportsMultiple: false,
  },
  async availability(context) {
    return serverAvailability(context, conversationAdapter);
  },
  async openPicker(context): Promise<ScratchpadSelection[]> {
    context.openConversationPicker();
    return [];
  },
};

registerRendererScratchpadProvider(localFileAdapter);
registerRendererScratchpadProvider(localFolderAdapter);
registerRendererScratchpadProvider(conversationAdapter);
