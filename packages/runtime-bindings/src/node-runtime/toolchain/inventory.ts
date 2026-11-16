import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const MANAGED_TOOL_NAMES = ['uv', 'node', 'git', 'python'] as const;

export type ManagedToolName = typeof MANAGED_TOOL_NAMES[number];

export type InventoryEntry = {
  version: string;
  sha256?: string;
  installedAt: string;
};

export type InventorySnapshot = {
  schemaVersion: 1;
  binaries: Partial<Record<ManagedToolName, InventoryEntry>>;
};

const EMPTY_INVENTORY: InventorySnapshot = Object.freeze({
  schemaVersion: 1,
  binaries: {},
});

let writeQueue = Promise.resolve();

export class ToolchainInventory {
  constructor(private readonly inventoryPath: string) {}

  static atRuntimeHome(runtimeHome: string): ToolchainInventory {
    return new ToolchainInventory(join(runtimeHome, 'toolchain', 'inventory.json'));
  }

  get path(): string {
    return this.inventoryPath;
  }

  async read(): Promise<InventorySnapshot> {
    if (!existsSync(this.inventoryPath)) return EMPTY_INVENTORY;
    try {
      const raw = await readFile(this.inventoryPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object') return EMPTY_INVENTORY;
      const schemaVersion = (parsed as { schemaVersion?: unknown }).schemaVersion;
      if (schemaVersion !== 1) return EMPTY_INVENTORY;
      const binaries = (parsed as { binaries?: unknown }).binaries;
      if (!binaries || typeof binaries !== 'object') return EMPTY_INVENTORY;
      return { schemaVersion: 1, binaries: normalizeBinaries(binaries as Record<string, unknown>) };
    } catch {
      return EMPTY_INVENTORY;
    }
  }

  async getEntry(name: ManagedToolName): Promise<InventoryEntry | null> {
    const snapshot = await this.read();
    return snapshot.binaries[name] ?? null;
  }

  async setEntry(name: ManagedToolName, entry: InventoryEntry): Promise<void> {
    await enqueueWrite(async () => {
      const snapshot = await this.read();
      await this.persist({
        schemaVersion: 1,
        binaries: { ...snapshot.binaries, [name]: entry },
      });
    });
  }

  async removeEntry(name: ManagedToolName): Promise<void> {
    await enqueueWrite(async () => {
      const snapshot = await this.read();
      if (!snapshot.binaries[name]) return;
      const binaries = { ...snapshot.binaries };
      delete binaries[name];
      await this.persist({ schemaVersion: 1, binaries });
    });
  }

  async matchesPinned(name: ManagedToolName, pinned: { version: string; sha256?: string }): Promise<boolean | null> {
    const entry = await this.getEntry(name);
    if (!entry) return null;
    if (entry.version !== pinned.version) return false;
    if (pinned.sha256 != null && entry.sha256 != null && entry.sha256 !== pinned.sha256) return false;
    return true;
  }

  private async persist(snapshot: InventorySnapshot): Promise<void> {
    await mkdir(dirname(this.inventoryPath), { recursive: true });
    const tempPath = `${this.inventoryPath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    await rename(tempPath, this.inventoryPath);
  }
}

function enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(fn, fn);
  writeQueue = run.then(() => undefined, () => undefined);
  return run;
}

function normalizeBinaries(input: Record<string, unknown>): InventorySnapshot['binaries'] {
  const out: InventorySnapshot['binaries'] = {};
  for (const [key, value] of Object.entries(input)) {
    if (!isManagedToolName(key)) continue;
    if (!value || typeof value !== 'object') continue;
    const entry = value as Partial<InventoryEntry>;
    if (typeof entry.version !== 'string' || typeof entry.installedAt !== 'string') continue;
    out[key] = {
      version: entry.version,
      installedAt: entry.installedAt,
      sha256: typeof entry.sha256 === 'string' ? entry.sha256 : undefined,
    };
  }
  return out;
}

export function isManagedToolName(value: string): value is ManagedToolName {
  return (MANAGED_TOOL_NAMES as readonly string[]).includes(value);
}

export function nowIso(): string {
  return new Date().toISOString();
}
