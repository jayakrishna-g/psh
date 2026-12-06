import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RUNTIME_BINARY_ENV_VAR,
  packagedRuntimeBinaryPath,
  resolvePackagedRuntimeBinary,
  resolveRuntimeBinary,
  resolveRuntimeBinaryDownloadEntry,
  runtimeBinaryInstallCapabilities,
  runtimeBinaryPackageRoot,
  runtimeExecutableName,
  runtimePlatformKey,
} from '../../src/node-runtime/runtime-binary.js';
import { variant } from '../../src/node-runtime/variant.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..', '..');

test('runtimePlatformKey uses Node platform and arch names', () => {
  assert.equal(runtimePlatformKey('darwin', 'arm64'), 'darwin-arm64');
  assert.equal(runtimePlatformKey('linux', 'x64'), 'linux-x64');
});

test('runtimeExecutableName adds a Windows executable suffix', () => {
  assert.equal(runtimeExecutableName('cairnly-local-runtime', 'win32'), 'cairnly-local-runtime.exe');
  assert.equal(runtimeExecutableName('cairnly-local-runtime.exe', 'win32'), 'cairnly-local-runtime.exe');
  assert.equal(runtimeExecutableName('cairnly-local-runtime', 'darwin'), 'cairnly-local-runtime');
});

test('runtimeBinaryPackageRoot resolves the package root from nested implementation folders', () => {
  assert.equal(runtimeBinaryPackageRoot(), packageRoot);
});

test('packagedRuntimeBinaryPath uses the package-local convention without a manifest', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bin-'));
  try {
    assert.equal(
      packagedRuntimeBinaryPath({
        packageRoot: root,
        platform: 'darwin',
        arch: 'arm64',
        command: 'cairnly-local-runtime',
      }),
      join(root, 'runtime-bin', 'darwin-arm64', 'cairnly-local-runtime'),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveRuntimeBinary reads a package-local manifest when present', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bin-manifest-'));
  try {
    mkdirSync(join(root, 'runtime-bin'), { recursive: true });
    writeFileSync(
      join(root, 'runtime-bin', 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        runtimeVersion: '26.522.0',
        installModel: { source: 'embedded-wheel' },
        platforms: {
          'darwin-arm64': {
            path: 'custom/cairnly-local-runtime',
            sha256: 'abc123',
          },
        },
      }),
    );

    const resolved = resolveRuntimeBinary({
      packageRoot: root,
      platform: 'darwin',
      arch: 'arm64',
      env: {},
    });

    assert.equal(resolved.source, 'package');
    assert.equal(resolved.path, join(root, 'runtime-bin', 'custom', 'cairnly-local-runtime'));
    assert.equal(resolved.exists, false);
    assert.equal(resolved.manifest?.runtimeVersion, '26.522.0');
    assert.deepEqual(resolved.manifest?.installModel, { source: 'embedded-wheel' });
    assert.equal(resolved.manifestEntry?.sha256, 'abc123');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runtimeBinaryInstallCapabilities detects an offline embedded runtime image', () => {
  assert.deepEqual(
    runtimeBinaryInstallCapabilities(
      {
        installModel: {
          source: 'embedded-runtime-image',
          offline: true,
          bundledDependencyGroups: [],
        },
      },
      {
        path: 'win32-x64/cairnly-local-runtime.exe',
        installModel: {
          offline: true,
          project: {
            bundledDependencyGroups: [],
          },
        },
      },
    ),
    { offline: true, bundledDependencyGroups: [] },
  );
});

test('resolveRuntimeBinaryDownloadEntry follows the canonical manifest for a missing platform', async () => {
  const manifestUrl = 'https://artifacts.example/cairnly/1.2.3/runtime-bin/manifest.json';
  const sha256 = 'a'.repeat(64);
  const packagedManifest = {
    schemaVersion: 1,
    builder: 'pyapp',
    channel: 'latest',
    runtimeVersion: '1.2.3',
    runtimePackageVersion: '1.2.3',
    packageVersion: '1.2.3',
    installModel: { source: 'embedded-wheel' },
    artifactSource: {
      kind: 'ci-artifact',
      baseUrl: 'https://artifacts.example/cairnly/1.2.3/runtime-bin',
      version: '1.2.3',
    },
    artifactManifest: manifestUrl,
    platforms: {
      'darwin-arm64': {
        path: 'darwin-arm64/cairnly-local-runtime',
        url: 'https://artifacts.example/cairnly/1.2.3/runtime-bin/darwin-arm64/cairnly-local-runtime',
        sha256: 'b'.repeat(64),
        size: 100,
        artifact: { kind: 'ci-artifact', version: '1.2.3', filename: 'cairnly-local-runtime' },
      },
    },
  };
  let fetched = '';
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    fetched = String(input);
    // JFrog serves its HTML UI to Chromium's default browser identity.
    if (!new Headers(init?.headers).get('user-agent')?.startsWith('Cairnly-Runtime-Downloader/')) {
      return new Response('<html><title>JFrog</title></html>', {
        headers: { 'content-type': 'text/html' },
      });
    }
    return Response.json({
      ...packagedManifest,
      platforms: {
        ...packagedManifest.platforms,
        'linux-x64': {
          path: 'linux-x64/cairnly-local-runtime',
          url: 'https://artifacts.example/cairnly/1.2.3/runtime-bin/linux-x64/cairnly-local-runtime',
          sha256,
          size: 200,
        },
      },
    });
  }) as typeof fetch;

  const resolved = await resolveRuntimeBinaryDownloadEntry({
    manifest: packagedManifest,
    platformKey: 'linux-x64',
    requiredRuntimeVersion: '1.2.3',
    fetchImpl,
  });

  assert.equal(fetched, manifestUrl);
  assert.equal(resolved?.source, 'canonical-manifest');
  assert.equal(resolved?.manifestUrl, manifestUrl);
  assert.equal(resolved?.entry.path, 'linux-x64/cairnly-local-runtime');
  assert.equal(resolved?.entry.sha256, sha256);
  assert.equal(resolved?.entry.size, 200);
  assert.deepEqual(resolved?.manifest.installModel, { source: 'embedded-wheel' });
});

test('resolveRuntimeBinaryDownloadEntry uses a complete packaged entry without fetching', async () => {
  const fetchImpl = (async () => {
    throw new Error('canonical manifest should not be fetched');
  }) as typeof fetch;
  const resolved = await resolveRuntimeBinaryDownloadEntry({
    manifest: {
      schemaVersion: 1,
      runtimeVersion: '1.2.3',
      platforms: {
        'linux-x64': {
          path: 'linux-x64/cairnly-local-runtime',
          url: 'https://artifacts.example/cairnly-local-runtime',
          sha256: 'A'.repeat(64),
          size: 200,
        },
      },
    },
    platformKey: 'linux-x64',
    requiredRuntimeVersion: '1.2.3',
    fetchImpl,
  });

  assert.equal(resolved?.source, 'packaged-manifest');
  assert.equal(resolved?.entry.sha256, 'a'.repeat(64));
});

test('resolveRuntimeBinaryDownloadEntry rejects a mismatched canonical manifest', async () => {
  const fetchImpl = (async () => Response.json({
    schemaVersion: 1,
    channel: 'latest',
    runtimeVersion: '1.2.4',
    packageVersion: '1.2.4',
    platforms: {
      'linux-x64': {
        path: 'linux-x64/cairnly-local-runtime',
        url: 'https://artifacts.example/cairnly-local-runtime',
        sha256: 'a'.repeat(64),
        size: 200,
      },
    },
  })) as typeof fetch;

  await assert.rejects(
    () => resolveRuntimeBinaryDownloadEntry({
      manifest: {
        schemaVersion: 1,
        channel: 'latest',
        runtimeVersion: '1.2.3',
        packageVersion: '1.2.3',
        artifactManifest: 'https://artifacts.example/cairnly/1.2.3/runtime-bin/manifest.json',
      },
      platformKey: 'linux-x64',
      requiredRuntimeVersion: '1.2.3',
      fetchImpl,
    }),
    /does not match packaged manifest/,
  );
});

test('resolveRuntimeBinaryDownloadEntry rejects unsafe canonical artifact paths', async () => {
  const fetchImpl = (async () => Response.json({
    schemaVersion: 1,
    channel: 'latest',
    runtimeVersion: '1.2.3',
    packageVersion: '1.2.3',
    platforms: {
      'linux-x64': {
        path: 'linux-x64/../cairnly-local-runtime',
        url: 'https://artifacts.example/cairnly-local-runtime',
        sha256: 'a'.repeat(64),
        size: 200,
      },
    },
  })) as typeof fetch;

  await assert.rejects(
    () => resolveRuntimeBinaryDownloadEntry({
      manifest: {
        schemaVersion: 1,
        channel: 'latest',
        runtimeVersion: '1.2.3',
        packageVersion: '1.2.3',
        artifactManifest: 'https://artifacts.example/cairnly/1.2.3/runtime-bin/manifest.json',
      },
      platformKey: 'linux-x64',
      requiredRuntimeVersion: '1.2.3',
      fetchImpl,
    }),
    /unsafe path/,
  );
});

test('resolveRuntimeBinary uses explicit and env overrides before package lookup', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bin-override-'));
  try {
    assert.equal(
      resolveRuntimeBinary({
        runtimeBinary: '/opt/cairnly/runtime',
        packageRoot: root,
        env: { [RUNTIME_BINARY_ENV_VAR]: '/env/cairnly/runtime' },
      }).path,
      '/opt/cairnly/runtime',
    );

    const envResolved = resolveRuntimeBinary({
      packageRoot: root,
      env: { [RUNTIME_BINARY_ENV_VAR]: '/env/cairnly/runtime' },
    });
    assert.equal(envResolved.source, 'env');
    assert.equal(envResolved.path, '/env/cairnly/runtime');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveRuntimeBinary prefers an Electron resources runtime over package fallback', () => {
  const resourcesRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bin-resources-'));
  const packageRoot = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bin-package-'));
  try {
    const command = variant.runtimeCommand;
    const resourcesBinary = packagedRuntimeBinaryPath({
      packageRoot: resourcesRoot,
      platform: process.platform,
      arch: process.arch,
      command,
    });
    const packageBinary = packagedRuntimeBinaryPath({
      packageRoot,
      platform: process.platform,
      arch: process.arch,
      command,
    });
    mkdirSync(dirname(resourcesBinary), { recursive: true });
    mkdirSync(dirname(packageBinary), { recursive: true });
    writeFileSync(resourcesBinary, '');
    writeFileSync(packageBinary, '');

    const resolved = resolveRuntimeBinary({
      packageRoot,
      resourceRoot: resourcesRoot,
      env: {},
    });

    assert.equal(resolved.path, resourcesBinary);
  } finally {
    rmSync(resourcesRoot, { recursive: true, force: true });
    rmSync(packageRoot, { recursive: true, force: true });
  }
});

test('resolvePackagedRuntimeBinary returns only existing package binaries', () => {
  const root = mkdtempSync(join(tmpdir(), 'cairnly-runtime-bin-existing-'));
  try {
    const binaryPath = packagedRuntimeBinaryPath({
      packageRoot: root,
      platform: process.platform,
      arch: process.arch,
      command: 'cairnly-local-runtime',
    });
    assert.equal(resolvePackagedRuntimeBinary({ packageRoot: root, command: 'cairnly-local-runtime' }), null);

    mkdirSync(dirname(binaryPath), { recursive: true });
    writeFileSync(binaryPath, '');

    const previousRuntimeBinary = process.env[RUNTIME_BINARY_ENV_VAR];
    process.env[RUNTIME_BINARY_ENV_VAR] = '/env/cairnly/runtime';
    try {
      assert.equal(
        resolvePackagedRuntimeBinary({ packageRoot: root, command: 'cairnly-local-runtime' }),
        binaryPath,
      );
    } finally {
      if (previousRuntimeBinary === undefined) {
        delete process.env[RUNTIME_BINARY_ENV_VAR];
      } else {
        process.env[RUNTIME_BINARY_ENV_VAR] = previousRuntimeBinary;
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
