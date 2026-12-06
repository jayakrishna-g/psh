import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, type Dirent } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import * as tar from 'tar';
import { SUPPORTED_TOOLCHAIN_TARGETS } from '../../src/node-runtime/toolchain/targets.js';
import { resolveManagedToolPath } from '../../src/node-runtime/toolchain/links.js';

import {
  MANAGED_TOOL_NAMES,
  ToolchainInventory,
  currentToolchainTarget,
  installManagedToolchain,
  loadManagedToolLockFile,
  runtimeToolchainPaths,
  splitToolchainTarget,
  type ManagedToolName,
  type ManagedToolLockFile,
  type ToolchainInstallProgress,
} from '../../src/node-runtime/toolchain/index.js';

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('bundled prereq locks parse to a pin for every managed tool', async () => {
  // Regression: parseManagedToolLockFile once filtered keys through a stale
  // private tool-name list, silently dropping newer tools from the
  // loaded lock and breaking the entire managed-prereq install with
  // "Missing managed tool pin(s)". Parse the real committed locks through the
  // real loader and require a pin for every MANAGED_TOOL_NAMES entry.
  const lockPaths = [
    join(PACKAGE_ROOT, 'prereqs.lock.json'),
    join(PACKAGE_ROOT, '..', '..', 'release', 'prereqs.lock.json'),
  ];
  for (const lockPath of lockPaths) {
    const lock = await loadManagedToolLockFile(lockPath);
    for (const name of MANAGED_TOOL_NAMES) {
      assert.ok(lock[name]?.version, `${lockPath} must pin ${name} and the parser must not drop it`);
    }
  }
});

const TOOL_VERSIONS: Record<ManagedToolName, string> = {
  uv: '0.11.11',
  node: '24.15.0',
  git: '2.51.0',
  python: '3.13.0',
};

const ALL_TOOLS = ['uv', 'node', 'git', 'python'] as const satisfies readonly ManagedToolName[];

test('installManagedToolchain installs prereqs end to end and reruns unchanged', {
  skip: currentToolchainTarget() ? false : `Unsupported toolchain target: ${process.platform}-${process.arch}`,
}, async () => {
  const target = currentToolchainTarget()!;
  const runtimeHome = await mkdtemp(join(tmpdir(), 'cairnly-toolchain-e2e-'));
  const artifacts = new FakeArtifactRepo();
  const lock = lockFor(ALL_TOOLS);
  const progress: ToolchainInstallProgress[] = [];

  try {
    for (const name of ALL_TOOLS) {
      await artifacts.addManagedToolArchive({ name, version: TOOL_VERSIONS[name], target });
    }

    const result = await installManagedToolchain({
      baseUrl: artifacts.origin,
      lock,
      runtimeHome,
      target,
      fetch: artifacts.fetch,
      maxConcurrentDownloads: 2,
      onProgress: (snapshot) => progress.push(snapshot),
    });

    assert.deepEqual([...result.installed].sort(), [...ALL_TOOLS].sort());
    assert.deepEqual(result.unchanged, []);
    assert.ok(
      artifacts.maxActiveArtifactFetches <= 2,
      `expected at most two concurrent artifacts, saw ${artifacts.maxActiveArtifactFetches}`,
    );

    const paths = runtimeToolchainPaths({ runtimeHome });
    const inventory = await ToolchainInventory.atRuntimeHome(runtimeHome).read();

    for (const name of ALL_TOOLS) {
      const fixture = toolFixture(name, target);
      const entry = inventory.binaries[name];
      assert.equal(entry?.version, TOOL_VERSIONS[name]);
      assert.match(entry?.sha256 ?? '', /^[a-f0-9]{64}$/);
      for (const installedPath of fixture.installedPaths) {
        assert.equal(
          existsSync(join(paths.versionsDir, name, TOOL_VERSIONS[name], installedPath)),
          true,
          `${name} installs ${installedPath}`,
        );
      }
      for (const commandName of fixture.commandNames) {
        assert.equal(
          existsSync(join(paths.libDir, commandName)),
          true,
          `${name} publishes ${commandName}`,
        );
      }
    }
    assert.equal('cairnly-local-runtime' in inventory.binaries, false);

    const statuses = statusesByTool(progress);
    for (const name of ALL_TOOLS) {
      assert.ok(statuses.get(name)?.has('checking'), `${name} reports checking`);
      assert.ok(statuses.get(name)?.has('downloading'), `${name} reports downloading`);
      assert.ok(statuses.get(name)?.has('extracting'), `${name} reports extracting`);
      assert.ok(statuses.get(name)?.has('publishing'), `${name} reports publishing`);
      assert.ok(statuses.get(name)?.has('done'), `${name} reports done`);
    }
    assert.equal(progress.at(-1)?.overall.fraction, 1);

    artifacts.resetRequests();
    progress.length = 0;
    const unchanged = await installManagedToolchain({
      baseUrl: artifacts.origin,
      lock,
      runtimeHome,
      target,
      fetch: artifacts.fetch,
      maxConcurrentDownloads: 2,
      onProgress: (snapshot) => progress.push(snapshot),
    });

    assert.deepEqual(unchanged.installed, []);
    assert.deepEqual([...unchanged.unchanged].sort(), [...ALL_TOOLS].sort());
    assert.equal(artifacts.archiveRequestCount(), 0, 'unchanged rerun fetches manifests but does not download archives');
    for (const name of ALL_TOOLS) {
      assert.ok(statusesByTool(progress).get(name)?.has('unchanged'), `${name} reports unchanged`);
    }

    await rm(join(paths.versionsDir, 'uv', TOOL_VERSIONS.uv), { recursive: true, force: true });
    artifacts.resetRequests();
    const repaired = await installManagedToolchain({
      baseUrl: artifacts.origin,
      lock,
      runtimeHome,
      target,
      fetch: artifacts.fetch,
      maxConcurrentDownloads: 2,
    });

    assert.deepEqual(repaired.installed, ['uv']);
    assert.deepEqual([...repaired.unchanged].sort(), ['git', 'node', 'python']);
    assert.equal(artifacts.archiveRequestCount(), 1, 'missing install dir is repaired even when inventory matches');
    assert.equal(existsSync(join(paths.versionsDir, 'uv', TOOL_VERSIONS.uv, toolFixture('uv', target).installedPaths[0]!)), true);
  } finally {
    await rm(runtimeHome, { recursive: true, force: true });
  }
});

test('installManagedToolchain supports optional prereq subsets', {
  skip: currentToolchainTarget() ? false : `Unsupported toolchain target: ${process.platform}-${process.arch}`,
}, async () => {
  const target = currentToolchainTarget()!;
  const runtimeHome = await mkdtemp(join(tmpdir(), 'cairnly-toolchain-subset-e2e-'));
  const artifacts = new FakeArtifactRepo();
  const selected = ['uv', 'python'] as const satisfies readonly ManagedToolName[];

  try {
    for (const name of selected) {
      await artifacts.addManagedToolArchive({ name, version: TOOL_VERSIONS[name], target });
    }

    const result = await installManagedToolchain({
      baseUrl: artifacts.origin,
      lock: lockFor(ALL_TOOLS),
      tools: [...selected],
      runtimeHome,
      target,
      fetch: artifacts.fetch,
    });

    assert.deepEqual([...result.installed].sort(), [...selected].sort());
    assert.deepEqual(result.unchanged, []);

    const inventory = await ToolchainInventory.atRuntimeHome(runtimeHome).read();
    assert.deepEqual(Object.keys(inventory.binaries).sort(), [...selected].sort());
    assert.equal(artifacts.requestedPath('/manifests/v3/node/24.15.0.json'), false);
    assert.equal(artifacts.requestedPath('/manifests/v3/git/2.51.0.json'), false);
  } finally {
    await rm(runtimeHome, { recursive: true, force: true });
  }
});

test('installManagedToolchain cleans prereq staging state after corrupt archive failure', {
  skip: currentToolchainTarget() ? false : `Unsupported toolchain target: ${process.platform}-${process.arch}`,
}, async () => {
  const target = currentToolchainTarget()!;
  const runtimeHome = await mkdtemp(join(tmpdir(), 'cairnly-toolchain-failure-e2e-'));
  const artifacts = new FakeArtifactRepo();
  const version = '0.0.0-corrupt';

  try {
    artifacts.addArchive({
      name: 'uv',
      version,
      target,
      body: Buffer.from('this is not a tar archive'),
      archiveType: 'tar.gz',
    });

    await assert.rejects(() => installManagedToolchain({
      baseUrl: artifacts.origin,
      lock: { uv: { version } },
      tools: ['uv'],
      runtimeHome,
      target,
      fetch: artifacts.fetch,
    }));

    assert.equal(await ToolchainInventory.atRuntimeHome(runtimeHome).getEntry('uv'), null);
    assert.equal(existsSync(join(runtimeHome, 'toolchain', 'versions', 'uv', version)), false);

    const writtenPaths = await listRelative(runtimeHome);
    assert.equal(writtenPaths.some((path) => path.endsWith('.part')), false);
    assert.equal(writtenPaths.some((path) => path.includes('.staging')), false);
  } finally {
    await rm(runtimeHome, { recursive: true, force: true });
  }
});

for (const damage of ['missing', 'directory'] as const) {
  test(`installManagedToolchain rejects a valid archive with a ${damage} command`, async () => {
    const target = currentToolchainTarget()!;
    const runtimeHome = await mkdtemp(join(tmpdir(), 'cairnly-toolchain-incomplete-'));
    const artifacts = new FakeArtifactRepo();
    const version = TOOL_VERSIONS.git;
    try {
      // A valid, checksum-matched release archive with the wrong payload.
      artifacts.addArchive({ name: 'git', version, target,
        body: damage === 'missing' ? await createToolArchive('uv', target)
          : await createToolArchive('git', target, { commandDirectory: true }),
        archiveType: 'tar.gz' });
      await assert.rejects(installManagedToolchain({
        baseUrl: artifacts.origin, lock: { git: { version } }, tools: ['git'],
        runtimeHome, target, fetch: artifacts.fetch,
      }), /missing.*command/i);
      assert.equal(await ToolchainInventory.atRuntimeHome(runtimeHome).getEntry('git'), null);
      assert.equal(existsSync(join(runtimeHome, 'toolchain', 'versions', 'git', version)), false);
      const written = await listRelative(runtimeHome);
      assert.equal(written.some(path => path.endsWith('.part') || path.includes('.staging')), false);
    } finally {
      await rm(runtimeHome, { recursive: true, force: true });
    }
  });

}

for (const name of ALL_TOOLS) {
  for (const damage of ['command-missing', 'command-directory', 'alias-missing', 'inventory-missing']) {
    test(`managed ${name} repairs ${damage} without resetting other tools`, async () => {
      const target = currentToolchainTarget()!;
      const runtimeHome = await mkdtemp(join(tmpdir(), 'cairnly repair 空格 '));
      const artifacts = new FakeArtifactRepo();
      const tools: ManagedToolName[] = [name, name === 'uv' ? 'git' : 'uv'];
      try {
        for (const tool of tools) {
          await artifacts.addManagedToolArchive({ name: tool, version: TOOL_VERSIONS[tool], target });
        }
        const options = { baseUrl: artifacts.origin, lock: lockFor(tools), tools,
          runtimeHome, target, fetch: artifacts.fetch };
        await installManagedToolchain(options);
        const inventory = ToolchainInventory.atRuntimeHome(runtimeHome);
        const otherBefore = await inventory.getEntry(tools[1]!);
        const paths = runtimeToolchainPaths({ runtimeHome });
        const fixture = toolFixture(name, target);
        if (damage === 'inventory-missing') {
          await inventory.removeEntry(name);
        } else if (damage === 'alias-missing') {
          await rm(join(paths.libDir, fixture.commandNames[0]!), { force: true });
        } else {
          const command = join(paths.versionsDir, name, TOOL_VERSIONS[name], fixture.installedPaths[0]!);
          await rm(command, { force: true });
          if (damage === 'command-directory') await mkdir(command);
        }
        artifacts.resetRequests();
        const result = await installManagedToolchain(options);
        assert.deepEqual(result.installed, damage === 'alias-missing' ? [] : [name]);
        assert.equal(artifacts.archiveRequestCount(), damage === 'alias-missing' ? 0 : 1);
        for (const command of fixture.commandNames) {
          assert.ok((await readFile(join(paths.libDir, command))).byteLength > 0,
            `${name} must publish a readable command after recovery`);
        }
        assert.deepEqual(await inventory.getEntry(tools[1]!), otherBefore);
        assert.equal((await inventory.getEntry(name))?.version, TOOL_VERSIONS[name]);
      } finally {
        await rm(runtimeHome, { recursive: true, force: true });
      }
    });
  }
}

test('failed tool upgrade preserves the working version and a later retry succeeds', async () => {
  const target = currentToolchainTarget()!;
  const runtimeHome = await mkdtemp(join(tmpdir(), 'cairnly-tool-upgrade-'));
  const artifacts = new FakeArtifactRepo();
  const before = '1.0.0';
  const after = '2.0.0';
  const install = (version: string) => installManagedToolchain({ baseUrl: artifacts.origin,
    lock: { git: { version } }, tools: ['git'], runtimeHome, target, fetch: artifacts.fetch });
  try {
    await artifacts.addManagedToolArchive({ name: 'git', version: before, target });
    await install(before);
    const inventory = ToolchainInventory.atRuntimeHome(runtimeHome);
    const entry = await inventory.getEntry('git');
    const command = join(runtimeHome, 'toolchain', 'lib', toolFixture('git', target).commandNames[0]!);
    const bytes = await readFile(command);
    artifacts.addArchive({ name: 'git', version: after, target,
      body: await createToolArchive('uv', target), archiveType: 'tar.gz' });
    await assert.rejects(install(after), /missing.*command/i);
    assert.deepEqual(await inventory.getEntry('git'), entry);
    assert.deepEqual(await readFile(command), bytes);
    await artifacts.addManagedToolArchive({ name: 'git', version: after, target });
    assert.deepEqual((await install(after)).installed, ['git']);
    assert.equal((await inventory.getEntry('git'))?.version, after);
    assert.equal((await listRelative(runtimeHome)).some(path => path.includes('.staging') || path.endsWith('.part')), false);
  } finally {
    await rm(runtimeHome, { recursive: true, force: true });
  }
});

for (const target of SUPPORTED_TOOLCHAIN_TARGETS) {
  test(`managed command skips a directory candidate and reuses its valid alternative for ${target}`, async () => {
    const runtimeHome = await mkdtemp(join(tmpdir(), 'cairnly-command-candidate-'));
    const artifacts = new FakeArtifactRepo();
    try {
      await artifacts.addManagedToolArchive({ name: 'uv', version: TOOL_VERSIONS.uv, target });
      const options = { baseUrl: artifacts.origin, lock: lockFor(['uv']), tools: ['uv'] as ManagedToolName[],
        runtimeHome, target, fetch: artifacts.fetch };
      await installManagedToolchain(options);
      const command = toolFixture('uv', target).commandNames[0]!;
      const installed = join(runtimeHome, 'toolchain/versions/uv', TOOL_VERSIONS.uv);
      const original = join(installed, command);
      const alternative = join(installed, 'bin', command);
      const bytes = await readFile(original);
      await mkdir(dirname(alternative));
      await rename(original, alternative);
      await mkdir(original);
      artifacts.resetRequests();
      assert.deepEqual((await installManagedToolchain(options)).unchanged, ['uv']);
      assert.deepEqual(await readFile(join(runtimeHome, 'toolchain/lib', command)), bytes);
      assert.equal(await resolveManagedToolPath(ToolchainInventory.atRuntimeHome(runtimeHome), 'uv', 'uv',
        { runtimeHome, target }), alternative);
      assert.equal(artifacts.archiveRequestCount(), 0);
    } finally {
      await rm(runtimeHome, { recursive: true, force: true });
    }
  });

  test(`managed tool archive layout installs and reuses every command for ${target}`, async () => {
    // Model each release layout on every CI host. Native execution is a separate gate.
    const runtimeHome = await mkdtemp(join(tmpdir(), 'cairnly-platform-layout-'));
    const artifacts = new FakeArtifactRepo();
    try {
      for (const name of ALL_TOOLS) await artifacts.addManagedToolArchive({ name, version: TOOL_VERSIONS[name], target });
      const options = { baseUrl: artifacts.origin, lock: lockFor(ALL_TOOLS), tools: [...ALL_TOOLS],
        runtimeHome, target, fetch: artifacts.fetch };
      assert.deepEqual(new Set((await installManagedToolchain(options)).installed), new Set(ALL_TOOLS));
      for (const name of ALL_TOOLS) {
        for (const command of toolFixture(name, target).commandNames) {
          assert.ok((await readFile(join(runtimeHome, 'toolchain/lib', command))).length > 0, `${target}/${command}`);
        }
      }
      artifacts.resetRequests();
      assert.deepEqual(new Set((await installManagedToolchain(options)).unchanged), new Set(ALL_TOOLS));
      assert.equal(artifacts.archiveRequestCount(), 0);
    } finally {
      await rm(runtimeHome, { recursive: true, force: true });
    }
  });
}

class FakeArtifactRepo {
  readonly origin = 'https://fake-artifacts.local/cairnly';
  private readonly entries = new Map<string, { body: Buffer; contentType: string; delayMs?: number }>();
  private readonly requests: string[] = [];
  private activeArtifactFetches = 0;
  maxActiveArtifactFetches = 0;

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input.toString() : input.url);
    const path = url.pathname.replace(/^\/cairnly/, '') || '/';
    this.requests.push(path);
    const entry = this.entries.get(path);
    if (!entry) {
      return new Response(`not found: ${path}`, { status: 404 });
    }

    const isArtifact = path.startsWith('/archives/');
    if (isArtifact) {
      this.activeArtifactFetches += 1;
      this.maxActiveArtifactFetches = Math.max(this.maxActiveArtifactFetches, this.activeArtifactFetches);
    }
    try {
      if (entry.delayMs) await delay(entry.delayMs, init?.signal ?? undefined);
      return new Response(new Uint8Array(entry.body), {
        status: 200,
        headers: {
          'Content-Type': entry.contentType,
          'Content-Length': String(entry.body.byteLength),
        },
      });
    } finally {
      if (isArtifact) this.activeArtifactFetches -= 1;
    }
  };

  async addManagedToolArchive(opts: { name: ManagedToolName; version: string; target: string }): Promise<void> {
    this.addArchive({
      ...opts,
      body: await createToolArchive(opts.name, opts.target),
      archiveType: 'tar.gz',
      delayMs: 20,
    });
  }

  addArchive(opts: {
    name: ManagedToolName;
    version: string;
    target: string;
    body: Buffer;
    archiveType: 'tar.gz' | 'tar.xz' | 'zip';
    delayMs?: number;
  }): void {
    const { platform, arch } = splitToolchainTarget(opts.target);
    const archivePath = `/archives/${opts.name}/${opts.version}/${opts.target}.archive`;
    const sha256 = createHash('sha256').update(opts.body).digest('hex');
    this.entries.set(archivePath, {
      body: opts.body,
      contentType: 'application/octet-stream',
      delayMs: opts.delayMs,
    });
    this.entries.set(`/manifests/v3/${opts.name}/${opts.version}.json`, {
      body: Buffer.from(JSON.stringify({
        name: opts.name,
        version: opts.version,
        files: [{
          platform,
          arch,
          url: archivePath,
          sha256,
          size: opts.body.byteLength,
          archiveType: opts.archiveType,
        }],
      })),
      contentType: 'application/json',
    });
  }

  archiveRequestCount(): number {
    return this.requests.filter((path) => path.startsWith('/archives/')).length;
  }

  requestedPath(path: string): boolean {
    return this.requests.includes(path);
  }

  resetRequests(): void {
    this.requests.length = 0;
    this.maxActiveArtifactFetches = 0;
  }
}

function lockFor(tools: readonly ManagedToolName[]): ManagedToolLockFile {
  const lock: ManagedToolLockFile = {};
  for (const name of tools) {
    lock[name] = { version: TOOL_VERSIONS[name] };
  }
  return lock;
}

async function createToolArchive(
  name: ManagedToolName, target: string, options: { commandDirectory?: boolean } = {},
): Promise<Buffer> {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-toolchain-archive-'));
  try {
    const source = join(root, 'src');
    const archive = join(root, 'payload.tar.gz');
    for (const path of toolFixture(name, target).archivePaths) {
      const filePath = join(source, path);
      await mkdir(dirname(filePath), { recursive: true });
      if (options.commandDirectory) {
        await mkdir(filePath, { recursive: true });
      } else {
        await writeFile(filePath, `${name}:${target}:${path}\n`, 'utf8');
        await chmod(filePath, 0o755);
      }
    }
    const roots = [...new Set(toolFixture(name, target).archivePaths.map((path) => path.split('/')[0]!))];
    await tar.c({ cwd: source, file: archive, gzip: true, portable: true }, roots);
    return await readFile(archive);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function toolFixture(name: ManagedToolName, target: string): {
  archivePaths: string[];
  installedPaths: string[];
  commandNames: string[];
} {
  const isWindows = splitToolchainTarget(target).platform === 'win32';
  switch (name) {
    case 'uv':
      return isWindows
        ? {
          archivePaths: ['uv.exe', 'uvx.exe'],
          installedPaths: ['uv.exe', 'uvx.exe'],
          commandNames: ['uv.exe', 'uvx.exe'],
        }
        : {
          archivePaths: ['top/uv', 'top/uvx'],
          installedPaths: ['uv', 'uvx'],
          commandNames: ['uv', 'uvx'],
        };
    case 'node':
      return isWindows
        ? {
          archivePaths: ['top/node.exe', 'top/npm.cmd', 'top/npx.cmd'],
          installedPaths: ['node.exe', 'npm.cmd', 'npx.cmd'],
          commandNames: ['node.exe', 'npm.cmd', 'npx.cmd'],
        }
        : {
          archivePaths: ['top/bin/node', 'top/bin/npm', 'top/bin/npx'],
          installedPaths: ['bin/node', 'bin/npm', 'bin/npx'],
          commandNames: ['node', 'npm', 'npx'],
        };
    case 'git':
      return isWindows
        ? {
          archivePaths: ['top/cmd/git.exe'],
          installedPaths: ['cmd/git.exe'],
          commandNames: ['git.cmd'],
        }
        : {
          archivePaths: ['top/bin/git'],
          installedPaths: ['bin/git'],
          commandNames: ['git'],
        };
    case 'python':
      return isWindows
        ? {
          archivePaths: ['python/python.exe'],
          installedPaths: ['python/python.exe'],
          commandNames: ['python3.cmd'],
        }
        : {
          archivePaths: ['python/bin/python3'],
          installedPaths: ['python/bin/python3'],
          commandNames: ['python3'],
        };
  }
}

function statusesByTool(snapshots: ToolchainInstallProgress[]): Map<ManagedToolName, Set<string>> {
  const out = new Map<ManagedToolName, Set<string>>();
  for (const snapshot of snapshots) {
    for (const tool of snapshot.tools) {
      if (!out.has(tool.name)) out.set(tool.name, new Set());
      out.get(tool.name)!.add(tool.status);
    }
  }
  return out;
}

async function listRelative(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      out.push(rel);
      if (entry.isDirectory()) await walk(join(dir, entry.name), rel);
    }
  }
  await walk(root, '');
  return out;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    }, { once: true });
  });
}
