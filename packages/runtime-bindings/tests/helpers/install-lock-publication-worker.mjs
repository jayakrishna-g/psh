// Filesystem-boundary fault injection lives only in this isolated test process.
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join, toNamespacedPath } from 'node:path';

const [runtimeHome, mode] = process.argv.slice(2);
const lockDir = toNamespacedPath(join(runtimeHome, '..', '.runtime.toolchain-install.lock'));
const ownerPath = join(lockDir, 'owner.json');
const writeFile = fs.writeFile;
let injected = false;
fs.writeFile = async (path, ...args) => {
  const target = mode === 'pause-recovery'
    ? String(path).includes('.recovery-') && String(path).endsWith('owner.json')
    : ['fail-write', 'fail-partial-write', 'pause-write'].includes(mode) && (path === ownerPath || basename(dirname(String(path))).startsWith('.runtime.toolchain-install.lock.pending-'));
  if (target && !injected) {
    injected = true;
    if (mode === 'fail-partial-write') {
      await writeFile(path, '{"pid":', ...args.slice(1));
      throw Object.assign(new Error('injected ENOSPC during owner publication'), { code: 'ENOSPC' });
    }
    if (mode === 'fail-write') throw Object.assign(new Error('injected ENOSPC before owner publication'), { code: 'ENOSPC' });
    process.send('publication-paused');
    await new Promise(resolve => process.once('message', resolve));
  }
  return writeFile(path, ...args);
};
const rm = fs.rm;
const rename = fs.rename;
async function beforeRemoval(path) {
  if (mode === 'pause-remove' && path === lockDir && !injected) {
    injected = true;
    process.send('removal-paused');
    await new Promise(resolve => process.once('message', resolve));
  }
}
fs.rm = async (path, ...args) => { await beforeRemoval(path); return rm(path, ...args); };
let sharingViolations = 0;
fs.rename = async (path, ...args) => {
  await beforeRemoval(path);
  if (mode === 'sharing-retire' && path === lockDir && sharingViolations < 3) {
    sharingViolations += 1;
    throw Object.assign(new Error('injected Windows sharing violation'), { code: 'EPERM' });
  }
  return rename(path, ...args);
};
syncBuiltinESMExports();
const { withToolchainInstallLock } = await import('../../src/node-runtime/toolchain/install-lock.ts');
try {
  await withToolchainInstallLock(async () => { process.send('entered'); }, { runtimeHome, retries: 0 });
  process.send('completed');
  if (mode === 'sharing-retire') process.send({ sharingViolations });
} catch (error) {
  process.send({ error: error.message, code: error.code });
}
process.disconnect();
