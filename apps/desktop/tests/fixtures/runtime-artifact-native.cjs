const assert = require('node:assert/strict');
const { readFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { app, net } = require('electron');
require('tsx/cjs');
const { configureRuntimeFetch } = require('../../../../packages/runtime-bindings/src/core/http.ts');
const { resolveRuntimeBinaryDownloadEntry } = require('../../../../packages/runtime-bindings/src/node-runtime/runtime-binary.ts');
const { downloadRuntimeBinary } = require('../../../../packages/runtime-bindings/src/node-runtime/runtime-binary-download.ts');
const { ArtifactDownloader } = require('../../../../packages/runtime-bindings/src/node-runtime/toolchain/artifact-downloader.ts');

const root = process.argv[2];
const config = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
app.setPath('userData', join(root, 'profile'));
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  // Pin the browser identity that caused the installed Desktop failure, at the
  // Chromium and Electron versions this fixture runs on.
  app.userAgentFallback = `Mozilla/5.0 Chrome/${process.versions.chrome} Electron/${process.versions.electron}`;
  const control = await net.fetch(config.manifest.artifactManifest);
  assert.match(await control.text(), /<title>JFrog<\/title>/);
  // Match Desktop's configured transport, including Ky's Request boundary.
  configureRuntimeFetch((input, init) => net.fetch(input instanceof URL ? input.href : input, init));
  const resolved = await resolveRuntimeBinaryDownloadEntry({
    manifest: config.manifest, platformKey: 'linux-x64', requiredRuntimeVersion: '1.2.3',
  });
  assert.equal(resolved.source, 'canonical-manifest');
  const destPath = join(root, 'downloaded-runtime');
  await downloadRuntimeBinary({ ...resolved.entry, destPath });
  assert.equal(readFileSync(destPath, 'utf8'), config.bytes);
  const downloader = new ArtifactDownloader({ baseUrl: config.origin, runtimeHome: join(root, 'toolchain'), target: 'linux-x64' });
  const installed = await downloader.ensure({ name: 'uv', version: '1.0.0', extract: async (archivePath, installDir) => {
    assert.equal(readFileSync(archivePath, 'utf8'), config.bytes);
    mkdirSync(installDir, { recursive: true });
    for (const command of ['uv', 'uvx']) writeFileSync(join(installDir, command), config.bytes);
  } });
  assert.equal(installed.status, 'installed');
  // Artifact headers must not change unrelated Chromium requests.
  assert.match(await (await net.fetch(config.manifest.artifactManifest)).text(), /<title>JFrog<\/title>/);
  console.log('Chromium Runtime manifest and verified binary download passed');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
