import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  ArtifactDownloader,
  ToolchainInstallOrchestrator,
  ToolchainInventory,
  buildManagedToolProvidersFromLock,
  installManagedToolchain,
  parseManagedToolLockFile,
  runtimeToolchainPaths,
  type ToolchainProvider,
} from '../../src/node-runtime/toolchain/index.js';

test('runtime toolchain paths default under CAIRNLY_HOME/runtime', () => {
  const previousHome = process.env.CAIRNLY_HOME;
  const previousRuntimeHome = process.env.CAIRNLY_RUNTIME_HOME;
  const root = mkdtempSync(join(tmpdir(), 'cairnly-toolchain-home-'));
  try {
    process.env.CAIRNLY_HOME = root;
    delete process.env.CAIRNLY_RUNTIME_HOME;

    const paths = runtimeToolchainPaths();

    assert.equal(paths.cairnlyHome, root);
    assert.equal(paths.runtimeHome, join(root, 'runtime'));
    assert.equal(paths.inventoryPath, join(root, 'runtime', 'toolchain', 'inventory.json'));
    assert.equal(paths.versionsDir, join(root, 'runtime', 'toolchain', 'versions'));
    assert.equal(paths.libDir, join(root, 'runtime', 'toolchain', 'lib'));
    assert.equal(paths.cacheDir, join(root, 'runtime', 'cache', 'downloads'));
  } finally {
    if (previousHome === undefined) delete process.env.CAIRNLY_HOME;
    else process.env.CAIRNLY_HOME = previousHome;
    if (previousRuntimeHome === undefined) delete process.env.CAIRNLY_RUNTIME_HOME;
    else process.env.CAIRNLY_RUNTIME_HOME = previousRuntimeHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test('managed tool lock parser ignores non-tool entries and builds providers', () => {
  const lock = parseManagedToolLockFile({
    uv: { version: '0.11.11', tag: 'uv-tag' },
    python: { version: '3.13.0' },
    node: { version: '24.15.0' },
    git: { version: '2.51.0' },
    'cairnly-local-runtime': { version: 'must-not-be-a-prereq' },
    $schema: 'ignored',
  });

  assert.deepEqual(Object.keys(lock).sort(), ['git', 'node', 'python', 'uv']);
  assert.equal(lock.uv?.version, '0.11.11');
  assert.deepEqual(
    buildManagedToolProvidersFromLock(lock, ['uv', 'python']).map((provider) => [provider.name, provider.version]),
    [
      ['uv', '0.11.11'],
      ['python', '3.13.0'],
    ],
  );
});

test('installManagedToolchain requires pins for requested optional tools', async () => {
  await assert.rejects(
    () => installManagedToolchain({
      baseUrl: 'https://example.invalid',
      lock: { uv: { version: '0.11.11' } },
      tools: ['uv', 'python'],
    }),
    /Missing managed tool pin\(s\): python/,
  );
});

test('ToolchainInstallOrchestrator honors bounded concurrency', async () => {
  const runtimeHome = mkdtempSync(join(tmpdir(), 'cairnly-toolchain-concurrency-'));
  let active = 0;
  let maxActive = 0;
  const providers: ToolchainProvider[] = ['uv', 'node', 'git', 'python'].map((name, index) => ({
    name: name as ToolchainProvider['name'],
    version: `1.0.${index}`,
    async install() {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return 'installed';
    },
  }));

  try {
    const orchestrator = new ToolchainInstallOrchestrator({
      baseUrl: 'https://example.invalid',
      providers,
      runtimeHome,
      signal: new AbortController().signal,
      maxConcurrentDownloads: 2,
      target: 'darwin-arm64',
    });

    const result = await orchestrator.run();

    assert.equal(maxActive, 2);
    assert.deepEqual(result.installed.sort(), ['git', 'node', 'python', 'uv']);
  } finally {
    rmSync(runtimeHome, { recursive: true, force: true });
  }
});

test('ToolchainInstallOrchestrator fails when command lib rebuild fails after successful providers', async () => {
  const runtimeHome = mkdtempSync(join(tmpdir(), 'cairnly-toolchain-lib-failure-'));
  const providers: ToolchainProvider[] = [{
    name: 'uv',
    version: '1.0.0',
    async install() {
      return 'installed';
    },
  }];

  try {
    await mkdir(join(runtimeHome, 'toolchain'), { recursive: true });
    writeFileSync(join(runtimeHome, 'toolchain', 'lib'), 'not a directory');

    const orchestrator = new ToolchainInstallOrchestrator({
      baseUrl: 'https://example.invalid',
      providers,
      runtimeHome,
      signal: new AbortController().signal,
      target: 'darwin-arm64',
    });

    await assert.rejects(
      () => orchestrator.run(),
      (err: unknown) => {
        assert.equal((err as Error).name, 'UnknownToolchainError');
        return true;
      },
    );
  } finally {
    rmSync(runtimeHome, { recursive: true, force: true });
  }
});

test('ArtifactDownloader installs from manifest and updates inventory', async () => {
  const runtimeHome = mkdtempSync(join(tmpdir(), 'cairnly-toolchain-download-'));
  const artifact = Buffer.from('fake uv archive bytes');
  const sha256 = createHash('sha256').update(artifact).digest('hex');
  const phases: string[] = [];
  const seenUrls: string[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seenUrls.push(url);
    // JFrog serves its browser UI for browser-identified downloads, with 200.
    // Both the manifest and archive must carry the machine download identity.
    if (new Headers(init?.headers).get('user-agent') !== 'Cairnly-Runtime-Downloader/1') {
      return new Response('<html><title>JFrog</title></html>', { status: 200 });
    }
    if (url.endsWith('/manifests/v3/uv/1.0.0.json')) {
      return new Response(JSON.stringify({
        name: 'uv',
        version: '1.0.0',
        files: [{
          platform: 'darwin',
          arch: 'arm64',
          url: 'archives/uv-1.0.0.tar.gz',
          sha256,
          size: artifact.byteLength,
        }],
      }), { status: 200 });
    }
    if (url.endsWith('/archives/uv-1.0.0.tar.gz')) {
      return new Response(artifact, { status: 200 });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;

  try {
    const downloader = new ArtifactDownloader({
      baseUrl: 'https://artifacts.example/cairnly',
      runtimeHome,
      target: 'darwin-arm64',
      fetch: fetchImpl,
    });

    const result = await downloader.ensure({
      name: 'uv',
      version: '1.0.0',
      onProgress: (progress) => phases.push(progress.phase),
      extract: async (archivePath, installDir) => {
        await mkdir(installDir, { recursive: true });
        writeFileSync(join(installDir, 'uv'), readFileSync(archivePath));
        writeFileSync(join(installDir, 'uvx'), readFileSync(archivePath));
      },
    });

    assert.deepEqual(result, { status: 'installed', version: '1.0.0', sha256 });
    assert.equal(existsSync(join(runtimeHome, 'toolchain', 'versions', 'uv', '1.0.0', 'uv')), true);
    assert.equal(existsSync(join(runtimeHome, 'cache', 'downloads', 'uv-1.0.0-darwin-arm64.archive')), true);
    assert.equal((await ToolchainInventory.atRuntimeHome(runtimeHome).getEntry('uv'))?.sha256, sha256);
    assert.deepEqual([...new Set(phases)], ['checking', 'downloading', 'extracting', 'publishing']);

    seenUrls.length = 0;
    const unchanged = await downloader.ensure({ name: 'uv', version: '1.0.0' });
    assert.deepEqual(unchanged, { status: 'unchanged', version: '1.0.0' });
    assert.deepEqual(seenUrls, ['https://artifacts.example/cairnly/manifests/v3/uv/1.0.0.json']);
  } finally {
    rmSync(runtimeHome, { recursive: true, force: true });
  }
});
