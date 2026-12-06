const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { copyHostRuntimeBinary, runtimeBinArchName } = require('../scripts/host-runtime-binary.cjs');

function makeSource() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cairnly-runtime-bin-src-'));
  for (const platformKey of ['darwin-arm64', 'darwin-x64', 'linux-x64']) {
    fs.mkdirSync(path.join(dir, platformKey), { recursive: true });
    fs.writeFileSync(path.join(dir, platformKey, 'cairnly-local-runtime-beta'), `bin-${platformKey}`);
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    runtimeVersion: '1.2.3',
    platforms: {
      'darwin-arm64': { path: 'darwin-arm64/cairnly-local-runtime-beta', sha256: 'a', url: 'https://gitlab/x/darwin-arm64' },
      'darwin-x64': { path: 'darwin-x64/cairnly-local-runtime-beta', sha256: 'b', url: 'https://gitlab/x/darwin-x64' },
      'linux-x64': { path: 'linux-x64/cairnly-local-runtime-beta', sha256: 'c', url: 'https://gitlab/x/linux-x64' },
    },
  }));
  return dir;
}

test('runtimeBinArchName maps the electron-builder Arch enum and passes strings through', () => {
  assert.equal(runtimeBinArchName(1), 'x64');
  assert.equal(runtimeBinArchName(3), 'arm64');
  assert.equal(runtimeBinArchName(4), 'universal');
  assert.equal(runtimeBinArchName('arm64'), 'arm64');
});

test('copyHostRuntimeBinary bundles only the host arch plus the canonical manifest pointer', () => {
  const src = makeSource();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'cairnly-runtime-bin-dest-'));
  try {
    const sourceManifestPath = path.join(src, 'manifest.json');
    const sourceManifest = JSON.parse(fs.readFileSync(sourceManifestPath, 'utf8'));
    delete sourceManifest.platforms['linux-x64'];
    sourceManifest.artifactManifest = 'https://artifacts.example/cairnly/1.2.3/runtime-bin/manifest.json';
    fs.writeFileSync(sourceManifestPath, JSON.stringify(sourceManifest));

    const result = copyHostRuntimeBinary({
      sourceRuntimeBinDir: src,
      destResourcesDir: dest,
      platform: 'darwin',
      arch: 3, // arm64
    });

    assert.deepEqual(result.platformKeys, ['darwin-arm64']);
    const binDir = path.join(dest, 'runtime-bin');
    // Host arch binary is present...
    assert.equal(fs.existsSync(path.join(binDir, 'darwin-arm64', 'cairnly-local-runtime-beta')), true);
    // ...the other platforms' binaries are NOT bundled.
    assert.equal(fs.existsSync(path.join(binDir, 'darwin-x64')), false);
    assert.equal(fs.existsSync(path.join(binDir, 'linux-x64')), false);
    // ...and its platform-local manifest points SSH at the canonical matrix.
    const manifest = JSON.parse(fs.readFileSync(path.join(binDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(Object.keys(manifest.platforms).sort(), ['darwin-arm64', 'darwin-x64']);
    assert.equal(manifest.platforms['linux-x64'], undefined);
    assert.equal(manifest.artifactManifest, 'https://artifacts.example/cairnly/1.2.3/runtime-bin/manifest.json');
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  }
});

test('copyHostRuntimeBinary copies both slices for a universal mac build', () => {
  const src = makeSource();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'cairnly-runtime-bin-dest-'));
  try {
    const result = copyHostRuntimeBinary({
      sourceRuntimeBinDir: src,
      destResourcesDir: dest,
      platform: 'darwin',
      arch: 'universal',
    });
    assert.deepEqual(result.platformKeys.sort(), ['darwin-arm64', 'darwin-x64']);
    const binDir = path.join(dest, 'runtime-bin');
    assert.equal(fs.existsSync(path.join(binDir, 'darwin-arm64', 'cairnly-local-runtime-beta')), true);
    assert.equal(fs.existsSync(path.join(binDir, 'darwin-x64', 'cairnly-local-runtime-beta')), true);
    assert.equal(fs.existsSync(path.join(binDir, 'linux-x64')), false);
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  }
});

test('copyHostRuntimeBinary returns null (skips) when there is no manifest', () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'cairnly-runtime-bin-empty-'));
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'cairnly-runtime-bin-dest-'));
  try {
    const result = copyHostRuntimeBinary({
      sourceRuntimeBinDir: src,
      destResourcesDir: dest,
      platform: 'linux',
      arch: 1,
    });
    assert.equal(result, null);
    assert.equal(fs.existsSync(path.join(dest, 'runtime-bin')), false);
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  }
});

test('copyHostRuntimeBinary throws without a manifest when runtime bundling is required', () => {
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'cairnly-runtime-bin-empty-'));
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'cairnly-runtime-bin-dest-'));
  try {
    assert.throws(
      () => copyHostRuntimeBinary({
        sourceRuntimeBinDir: src,
        destResourcesDir: dest,
        platform: 'darwin',
        arch: 1,
        required: true,
      }),
      /cannot package desktop without bundled runtime binary/,
    );
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  }
});

test('copyHostRuntimeBinary throws when the host platform has no manifest entry', () => {
  const src = makeSource();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'cairnly-runtime-bin-dest-'));
  try {
    assert.throws(
      () => copyHostRuntimeBinary({ sourceRuntimeBinDir: src, destResourcesDir: dest, platform: 'win32', arch: 1 }),
      /no entry for win32-x64/,
    );
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  }
});

test('copyHostRuntimeBinary throws when the manifest entry points at a missing file', () => {
  const src = makeSource();
  fs.rmSync(path.join(src, 'linux-x64', 'cairnly-local-runtime-beta'));
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'cairnly-runtime-bin-dest-'));
  try {
    assert.throws(
      () => copyHostRuntimeBinary({ sourceRuntimeBinDir: src, destResourcesDir: dest, platform: 'linux', arch: 1 }),
      /runtime binary for linux-x64 is missing/,
    );
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dest, { recursive: true, force: true });
  }
});
