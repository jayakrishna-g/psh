import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, toNamespacedPath } from 'node:path';
import { runtimeToolchainPaths } from './paths.js';

export type ToolchainInstallLockOptions = {
  runtimeHome?: string;
  staleMs?: number;
  retries?: number;
  minDelayMs?: number;
  maxDelayMs?: number;
};

export async function withToolchainInstallLock<T>(
  fn: () => Promise<T>,
  options: ToolchainInstallLockOptions = {},
): Promise<T> {
  const runtimeHome = options.runtimeHome ?? runtimeToolchainPaths().runtimeHome;
  // Recovery can nest claims beyond Win32's legacy MAX_PATH limit.
  const lockDir = toNamespacedPath(join(dirname(runtimeHome), `.${basename(runtimeHome)}.toolchain-install.lock`));
  const staleMs = options.staleMs ?? 5 * 60_000;
  const retries = options.retries ?? 5;
  const minDelayMs = options.minDelayMs ?? 500;
  const maxDelayMs = options.maxDelayMs ?? 2_000;

  await mkdir(dirname(lockDir), { recursive: true });
  const prepared = await prepareOwnerDirectory(lockDir);
  let acquired = false;
  try {
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (await publishOwnerDirectory(prepared, lockDir)
        || (await removeStaleLock(lockDir, staleMs) && await publishOwnerDirectory(prepared, lockDir))) {
        acquired = true;
        break;
      }
      if (attempt >= retries) {
        throw new Error(`Runtime toolchain install lock is already held at ${lockDir}`);
      }
      await delay(Math.min(maxDelayMs, minDelayMs * (attempt + 1)));
    }
    if (!acquired) throw new Error(`Runtime toolchain install lock could not be acquired at ${lockDir}`);
    return await fn();
  } finally {
    if (acquired) await retireOwnedDirectory(lockDir, prepared).catch(() => undefined);
    await rm(prepared.path, { recursive: true, force: true }).catch(() => undefined);
  }
}

type PreparedOwner = { path: string; identity: string };

async function prepareOwnerDirectory(destination: string): Promise<PreparedOwner> {
  const path = await mkdtemp(join(dirname(destination), `${basename(destination)}.pending-`));
  try {
    await writeFile(join(path, 'owner.json'), JSON.stringify({
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    }), { flag: 'wx' });
    return { path, identity: (await readLockSnapshot(path)).identity };
  } catch (err) {
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

async function publishOwnerDirectory(prepared: PreparedOwner, destination: string): Promise<boolean> {
  try {
    await stat(destination);
    // In particular, do not replace an empty legacy acquisition before its grace period.
    return false;
  } catch (err) {
    if (!isFsErrorCode(err, 'ENOENT')) throw err;
  }
  try {
    // Every new-format contender publishes a nonempty directory. Rename cannot
    // replace that directory, so readers never see a partial owner record.
    await rename(prepared.path, destination);
    return true;
  } catch (err) {
    if (isFsErrorCode(err, 'EEXIST') || isFsErrorCode(err, 'ENOTEMPTY')) return false;
    // Windows can report access denied when the destination appeared meanwhile.
    if (process.platform === 'win32' && (isFsErrorCode(err, 'EPERM') || isFsErrorCode(err, 'EACCES'))) {
      try { await stat(destination); return false; } catch { /* Preserve the original rename error. */ }
    }
    throw err;
  }
}

async function retireOwnedDirectory(destination: string, prepared: PreparedOwner): Promise<void> {
  // Remove through our private name, never recursively through the shared path.
  await renameVerifiedDirectory(destination, prepared.path, async () => {
    const info = await stat(destination, { bigint: true });
    return `${info.dev}:${info.ino}:${info.birthtimeNs}` === prepared.identity;
  });
}

async function renameVerifiedDirectory(source: string, destination: string, stillOwned: () => Promise<boolean>): Promise<boolean> {
  for (let attempt = 0; ; attempt += 1) {
    // A retry must never retire a different generation after a sharing violation.
    if (!await stillOwned()) return false;
    try {
      await rename(source, destination);
      return true;
    } catch (error) {
      // Concurrent descriptor readers briefly prevent directory renames on
      // Windows. Keep the claim while retrying; persistent denial stays closed.
      if (process.platform !== 'win32' || attempt >= 20
        || !(isFsErrorCode(error, 'EPERM') || isFsErrorCode(error, 'EACCES'))) throw error;
      await delay(50);
    }
  }
}

type LockSnapshot = { identity: string; owner: string | null; modifiedMs: number };

async function readLockSnapshot(lockDir: string): Promise<LockSnapshot> {
  const info = await stat(lockDir, { bigint: true });
  let owner: string | null;
  try {
    owner = await readFile(join(lockDir, 'owner.json'), 'utf8');
  } catch (err) {
    if (!isFsErrorCode(err, 'ENOENT')) throw err;
    owner = null;
  }
  return {
    identity: `${info.dev}:${info.ino}:${info.birthtimeNs}`,
    modifiedMs: Number(info.mtimeMs),
    owner,
  };
}

function ownerExited(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown } | null;
    const pid = parsed?.pid;
    if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (err) {
      return isFsErrorCode(err, 'ESRCH');
    }
  } catch {
    // A damaged or unreadable record is not evidence that its installer exited.
    return false;
  }
}

async function removeStaleLock(lockDir: string, staleMs: number, depth = 0): Promise<boolean> {
  let prepared: PreparedOwner | undefined;
  let claim: string | undefined;
  let removed = false;
  try {
    const observed = await readLockSnapshot(lockDir);
    const stale = observed.owner === null
      ? Date.now() - observed.modifiedMs > staleMs
      : ownerExited(observed.owner);
    if (!stale) return false;

    // Only one contender may remove the observed generation. Recovery claims
    // use the same complete-record publication as installation ownership.
    const generation = createHash('sha256').update(observed.identity).digest('hex');
    const candidate = join(lockDir, `.recovery-${generation}`);
    prepared = await prepareOwnerDirectory(candidate);
    if (!await publishOwnerDirectory(prepared, candidate)) {
      if (depth >= 8 || !await removeStaleLock(candidate, staleMs, depth + 1)) return false;
      if (!await publishOwnerDirectory(prepared, candidate)) return false;
    }
    claim = candidate;
    const retired = join(dirname(lockDir), `${basename(lockDir)}.retired-${randomUUID()}`);
    if (!await renameVerifiedDirectory(lockDir, retired, async () => {
      const current = await readLockSnapshot(lockDir);
      return current.identity === observed.identity && current.owner === observed.owner
        && (current.owner === null || ownerExited(current.owner));
    })) return false;
    removed = true;
    await rm(retired, { recursive: true, force: true }).catch(() => undefined);
    return true;
  } catch {
    // Includes another recovery holder, denied access and unreadable records.
    return false;
  } finally {
    if (prepared) {
      if (claim && !removed) await retireOwnedDirectory(claim, prepared).catch(() => undefined);
      await rm(prepared.path, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isFsErrorCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === code;
}
