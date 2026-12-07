const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const plist = require('plist');
const test = require('node:test');
const { validateConfiguration } = require('app-builder-lib/out/util/config/config.js');
const { newBaseUrl, newUrlFromBase } = require('electron-updater/out/util.js');

const configPath = path.join(__dirname, '..', 'electron-builder.config.cjs');
const TEST_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64');
const UPDATE_FEED_ENV_KEYS = [
  'PSH_UPDATE_GITHUB_OWNER',
  'PSH_UPDATE_GITHUB_REPO',
  'PSH_UPDATE_GITHUB_REPO_BETA',
  'PSH_UPDATE_GITHUB_REPO_NIGHTLY',
  'PSH_GITHUB_RELEASE_OWNER',
  'PSH_GITHUB_RELEASE_REPO',
  'DESKTOP_UPDATE_GATEWAY_URL',
];
// The config loads the developer's infra.env unless PSH_INFRA_ENV names another
// file. Point it at an empty one so local endpoint overrides cannot leak in.
const EMPTY_INFRA_ENV = path.join(mkdtempSync(path.join(tmpdir(), 'psh-empty-infra-env-')), 'infra.env');
writeFileSync(EMPTY_INFRA_ENV, '');

function loadConfig(env) {
  const previous = { ...process.env };
  Object.assign(process.env, {
    PSH_INFRA_ENV: EMPTY_INFRA_ENV,
    ...Object.fromEntries(UPDATE_FEED_ENV_KEYS.map((key) => [key, ''])),
    ...env,
  });
  delete require.cache[require.resolve(configPath)];
  try {
    return require(configPath);
  } finally {
    process.env = previous;
    delete require.cache[require.resolve(configPath)];
  }
}

test('electron-builder stable channel publishes to the configured GitHub repository', () => {
  const config = loadConfig({
    PSH_UPDATE_GITHUB_OWNER: 'example-org',
    PSH_UPDATE_GITHUB_REPO: 'psh',
    GH_TOKEN: 'test-token',
    API_GATEWAY_URL: 'https://gateway.example.test',
    PSH_DESKTOP_SECRETS_KEY: TEST_SECRETS_KEY,
  });

  assert.equal(config.productName, 'psh');
  assert.equal(config.appId, 'com.psh.desktop');
  assert.deepEqual(config.publish, [
    {
      provider: 'github',
      owner: 'example-org',
      repo: 'psh',
      channel: 'latest',
      releaseType: 'release',
      publishAutoUpdate: true,
    },
  ]);
  // The encrypted secrets pointer only carried the private update feed's
  // token. A GitHub Releases build ships no secret, whatever the env holds.
  assert.equal(config.extraResources.find((resource) => resource.to === 'app-secrets.json'), undefined);
  assert.doesNotMatch(JSON.stringify(config), /test-token/);
  assert.doesNotMatch(JSON.stringify(config), new RegExp(TEST_SECRETS_KEY.replace(/[+/=]/g, '\\$&')));
});

test('electron-builder accepts the older PSH_GITHUB_RELEASE_* spellings', () => {
  const config = loadConfig({
    PSH_GITHUB_RELEASE_OWNER: 'legacy-org',
    PSH_GITHUB_RELEASE_REPO: 'legacy-psh',
  });

  assert.equal(config.publish[0].owner, 'legacy-org');
  assert.equal(config.publish[0].repo, 'legacy-psh');
});

test('electron-builder defaults to the placeholder GitHub repository with no cloud config', () => {
  // A release build with no environment at all still gets an updater
  // provider (electron-builder only writes latest*.yml when one is set) and
  // never falls back to the psh Cloud gateway.
  for (const env of [
    { PSH_VARIANT: 'prod', ELECTRON_UPDATE_CHANNEL: '' },
    { RUNTIME_API_GATEWAY_URL: 'https://gateway.example.test', API_GATEWAY_URL: 'https://gateway.example.test' },
  ]) {
    const config = loadConfig(env);
    assert.equal(config.productName, 'psh');
    assert.deepEqual(config.publish, [
      {
        provider: 'github',
        owner: 'OWNER',
        repo: 'psh',
        channel: 'latest',
        releaseType: 'release',
        publishAutoUpdate: true,
      },
    ]);
  }
});

test('electron-builder uses the gateway feed only when DESKTOP_UPDATE_GATEWAY_URL opts in', () => {
  const config = loadConfig({
    DESKTOP_UPDATE_GATEWAY_URL: 'https://gateway.example.test/',
    PSH_UPDATE_GITHUB_OWNER: 'example-org',
  });

  assert.deepEqual(config.publish, [
    {
      provider: 'generic',
      url: 'https://gateway.example.test/v1/store/desktop-updates/stable',
      channel: 'latest',
    },
  ]);
});

test('electron-builder nightly variant resolves its own disjoint identity', () => {
  // CI (release.mjs releaseEnv) sets PSH_VARIANT_FILE to variant.nightly.json
  // plus RELEASE_CHANNEL / ELECTRON_UPDATE_CHANNEL=nightly. All identity
  // fields must come from the nightly manifest, never the beta one (that would
  // install Nightly into the pshBeta install dir and update-feed scope).
  const config = loadConfig({
    PSH_VARIANT_FILE: path.join(__dirname, '..', '..', '..', 'config', 'variant.nightly.json'),
    RELEASE_CHANNEL: 'nightly',
    ELECTRON_UPDATE_CHANNEL: 'nightly',
  });

  assert.equal(config.productName, 'psh Nightly');
  assert.equal(config.appId, 'com.psh.nightly.desktop');
  assert.equal(config.extraMetadata.name, 'psh-desktop-client-nightly');
  // Nightly debs carry the same Replaces escape hatch as beta: pre-fix
  // non-stable debs shipped under the stable package name and would conflict
  // with psh-desktop-client on upgrade.
  assert.deepEqual(config.deb, { fpm: ['--replaces', 'psh-desktop-client'] });
  assert.equal(config.nsis.include, 'installer.nsh');
});


test('electron-builder packaged name is channel-isolated (Windows NSIS install dir)', () => {
  // The NSIS one-click installer derives its install directory from the
  // sanitized packaged `name` (extraMetadata.name), not productName/appId.
  // Channels sharing it install into the same %LOCALAPPDATA%\Programs folder
  // and overwrite each other — so this must stay distinct per channel, and
  // stable must keep the original name so in-the-wild installs stay in place.
  const stable = loadConfig({
    ELECTRON_UPDATE_CHANNEL: '',
  });
  const beta = loadConfig({
    ELECTRON_UPDATE_CHANNEL: 'beta',
  });

  const dev = loadConfig({
    PSH_VARIANT_FILE: path.join(__dirname, '..', '..', '..', 'config', 'variant.dev.json'),
    ELECTRON_UPDATE_CHANNEL: '',
  });

  assert.equal(stable.extraMetadata.name, 'psh-desktop-client');
  assert.equal(beta.extraMetadata.name, 'psh-desktop-client-beta');
  assert.equal(dev.extraMetadata.name, 'psh-desktop-client-dev');
  assert.notEqual(stable.extraMetadata.name, beta.extraMetadata.name);

  // The packaged name becomes the NSIS install dir and the deb package name,
  // and the guard compares it against a literal — pin a conservative format
  // so a malformed variant manifest fails here, not in the packaging job.
  for (const config of [stable, beta, dev]) {
    assert.match(config.extraMetadata.name, /^[a-z0-9][a-z0-9._-]*$/);
  }
});

test('electron-builder NSIS include carries the stale-InstallLocation migration guard', () => {
  // Pre-fix beta installs recorded the shared stable install dir under their
  // GUID; upgrades reuse a recorded InstallLocation and run the recorded old
  // uninstaller, so without the preInit guard a fixed installer still lands
  // in — and wipes — the stable channel's directory.
  const config = loadConfig({});
  // Bare filename: resolved directly in the build-resources dir; a
  // 'build/'-prefixed value only works via getResource's projectDir fallback.
  assert.equal(config.nsis.include, 'installer.nsh');
  // The guard's channel gate assumes the one-click per-user installer, where
  // the install dir derives from the packaged name. Flipping either option
  // changes APP_FILENAME's derivation — revisit build/installer.nsh before
  // setting them.
  assert.equal(config.nsis.oneClick, undefined);
  assert.equal(config.nsis.perMachine, undefined);

  const script = readFileSync(path.join(__dirname, '..', 'build', 'installer.nsh'), 'utf8');
  assert.match(script, /!macro preInit/);
  // The guard must not run during the build-time uninstaller-generation pass
  // (the stub executes on the build machine).
  assert.match(script, /!ifndef BUILD_UNINSTALLER/);
  // Guard is compiled only into non-stable installers, keyed on the packaged
  // name (mode-independent), not APP_FILENAME.
  assert.match(script, /!if "\$\{APP_PACKAGE_NAME\}" != "psh-desktop-client"/);
  // It must both stop the install-dir reuse and stop the old uninstaller run.
  assert.match(script, /DeleteRegValue HKCU "\$\{INSTALL_REGISTRY_KEY\}" InstallLocation/);
  assert.match(script, /DeleteRegKey HKCU "\$\{UNINSTALL_REGISTRY_KEY\}"/);
  // Orphaned-file cleanup happens in customInstall, after the installer has
  // killed running instances — never in preInit, where the exe may be locked.
  assert.match(script, /!macro customInstall/);
  assert.match(script, /Delete "\$pshStaleInstallDir\\\$\{APP_EXECUTABLE_FILENAME\}"/);
});

test('electron-builder packages adaptive macOS monochrome tray images', () => {
  const config = loadConfig({});

  for (const file of [
    'resources/tray-dark.png',
    'resources/tray-dark@2x.png',
    'resources/tray-light.png',
    'resources/tray-light@2x.png',
  ]) {
    assert.ok(config.files.includes(file));
    assert.ok(existsSync(path.join(__dirname, '..', file)));
  }
});

test('electron-builder registers workspace launch integrations on every desktop OS', () => {
  const config = loadConfig({ PSH_VARIANT: 'prod' });
  const installerInclude = path.join(__dirname, '..', 'build', config.nsis.include);

  assert.deepEqual(config.protocols, [
    {
      name: 'psh Workspace',
      schemes: ['com.psh.desktop'],
      role: 'Editor',
    },
  ]);
  assert.deepEqual(config.mac.extendInfo.CFBundleDocumentTypes, [
    {
      CFBundleTypeName: 'psh Workspace',
      CFBundleTypeRole: 'Editor',
      LSHandlerRank: 'Alternate',
      LSItemContentTypes: ['public.folder'],
    },
  ]);
  assert.deepEqual(config.linux.mimeTypes, ['inode/directory']);
  assert.ok(existsSync(installerInclude));
  const installer = readFileSync(installerInclude, 'utf8');
  assert.match(installer, /Open in \$\{PRODUCT_NAME\}/);
  assert.match(installer, /Directory\\shell\\\$\{APP_ID\}/);
  assert.match(installer, /--open-workspace "%1"/);
  assert.match(installer, /Software\\Classes\\\$\{APP_ID\}/);
  assert.match(installer, /customUnInstall/);
});


test('electron-builder beta publishes GitHub prereleases to its own repository', () => {
  const config = loadConfig({
    PSH_UPDATE_GITHUB_OWNER: 'example-org',
    PSH_UPDATE_GITHUB_REPO: 'psh',
    ELECTRON_UPDATE_CHANNEL: 'beta',
    API_GATEWAY_URL: 'https://gateway.example.test',
  });

  assert.equal(config.productName, 'pshBeta');
  assert.equal(config.appId, 'com.psh.beta.desktop');
  assert.deepEqual(config.publish, [
    {
      provider: 'github',
      owner: 'example-org',
      repo: 'psh-beta',
      channel: 'beta',
      releaseType: 'prerelease',
      publishAutoUpdate: true,
    },
  ]);
  assert.equal(
    loadConfig({ ELECTRON_UPDATE_CHANNEL: 'beta', PSH_UPDATE_GITHUB_REPO_BETA: 'psh-insiders' }).publish[0].repo,
    'psh-insiders',
  );
});

test('electron-builder nightly publishes ordinary releases to its own repository', () => {
  const config = loadConfig({
    PSH_UPDATE_GITHUB_OWNER: 'example-org',
    PSH_VARIANT_FILE: path.join(__dirname, '..', '..', '..', 'config', 'variant.nightly.json'),
    ELECTRON_UPDATE_CHANNEL: 'nightly',
  });

  assert.equal(config.productName, 'psh Nightly');
  assert.equal(config.publish[0].repo, 'psh-nightly');
  assert.equal(config.publish[0].channel, 'nightly');
  assert.equal(config.publish[0].releaseType, 'release');
});

test('electron-builder GitHub publish config passes electron-builder schema validation', async () => {
  const config = loadConfig({
    ELECTRON_UPDATE_CHANNEL: 'beta',
    PSH_UPDATE_GITHUB_OWNER: 'example-org',
    PSH_UPDATE_GITHUB_REPO: 'psh',
  });

  await assert.doesNotReject(validateConfiguration(config, { isEnabled: false, add() {} }));
  const gateway = loadConfig({ DESKTOP_UPDATE_GATEWAY_URL: 'https://gateway.example.test' });
  await assert.doesNotReject(validateConfiguration(gateway, { isEnabled: false, add() {} }));
});

test('electron-builder afterPack bundles only the host-arch runtime binary, not the matrix', async () => {
  const runtimeBin = mkdtempSync(path.join(tmpdir(), 'psh-desktop-runtime-bin-'));
  const out = mkdtempSync(path.join(tmpdir(), 'psh-desktop-out-'));
  try {
    for (const platformKey of ['darwin-arm64', 'darwin-x64']) {
      mkdirSync(path.join(runtimeBin, platformKey), { recursive: true });
      writeFileSync(path.join(runtimeBin, platformKey, 'psh-local-runtime-beta'), `bin-${platformKey}`);
    }
    writeFileSync(path.join(runtimeBin, 'manifest.json'), JSON.stringify({
      schemaVersion: 1,
      artifactManifest: 'https://artifacts.example/psh/version/runtime-bin/manifest.json',
      platforms: {
        'darwin-arm64': { path: 'darwin-arm64/psh-local-runtime-beta', url: 'https://artifacts.example.test/darwin-arm64' },
        'darwin-x64': { path: 'darwin-x64/psh-local-runtime-beta', url: 'https://artifacts.example.test/darwin-x64' },
      },
    }));

    const config = loadConfig({ PSH_VARIANT: 'prod', PSH_DESKTOP_RUNTIME_BIN_RESOURCE_DIR: runtimeBin });
    // The full matrix is no longer copied wholesale via extraResources.
    assert.equal(config.extraResources.find((entry) => entry.to === 'runtime-bin'), undefined);

    await config.afterPack({
      electronPlatformName: 'darwin',
      arch: 3, // electron-builder Arch.arm64
      appOutDir: out,
      packager: { appInfo: { productName: 'psh', productFilename: 'psh' } },
    });

    const binDir = path.join(out, 'psh.app', 'Contents', 'Resources', 'runtime-bin');
    // Host arch binary present; the other arch is NOT bundled.
    assert.equal(existsSync(path.join(binDir, 'darwin-arm64', 'psh-local-runtime-beta')), true);
    assert.equal(existsSync(path.join(binDir, 'darwin-x64')), false);
    // The local manifest still ships with the canonical matrix pointer.
    const manifest = JSON.parse(readFileSync(path.join(binDir, 'manifest.json'), 'utf8'));
    assert.deepEqual(Object.keys(manifest.platforms).sort(), ['darwin-arm64', 'darwin-x64']);
    assert.equal(manifest.artifactManifest, 'https://artifacts.example/psh/version/runtime-bin/manifest.json');
  } finally {
    rmSync(runtimeBin, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test('electron-builder desktop runtime targets default to mac/linux x64 support and no windows arm64', () => {
  const config = loadConfig({});

  assert.deepEqual(config.mac.target, [
    { target: 'dmg', arch: ['arm64', 'x64'] },
    { target: 'zip', arch: ['arm64', 'x64'] },
  ]);
  assert.deepEqual(config.linux.target, [
    { target: 'AppImage', arch: ['x64', 'arm64'] },
    { target: 'deb', arch: ['x64', 'arm64'] },
  ]);
  assert.equal(config.win.artifactName, '${productName}-Setup-${version}.${ext}');
  assert.deepEqual(config.win.target, [{ target: 'nsis', arch: ['x64'] }]);
});

test('electron-builder can limit mac desktop CI builds to zip targets', () => {
  const config = loadConfig({ PSH_MAC_TARGETS: 'zip' });

  assert.deepEqual(config.mac.target, [{ target: 'zip', arch: ['arm64', 'x64'] }]);
});

test('electron-builder rejects unsupported mac desktop package targets', () => {
  assert.throws(
    () => loadConfig({ PSH_MAC_TARGETS: 'pkg' }),
    /Unsupported PSH_MAC_TARGETS value\(s\): pkg/,
  );
});

test('electron-builder signs and notarizes mac builds with tracked entitlements', () => {
  const config = loadConfig({
    RELEASE_SIGNING_REQUIRED: '1',
    SKIP_NOTARIZE: '0',
  });

  assert.equal(config.afterSign, undefined);
  assert.equal(config.mac.forceCodeSigning, true);
  assert.equal(config.mac.notarize, undefined);
  assert.equal(config.mac.entitlements, 'entitlements.mac.plist');
  assert.equal(config.mac.entitlementsInherit, 'entitlements.mac.plist');
});

test('electron-builder patches mac helper bundle names away from Electron', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'psh-helper-plist-'));
  // No runtime-bin here — this test only covers helper-plist + update config.
  const config = loadConfig({
    PSH_VARIANT: 'prod',
    PSH_DESKTOP_RUNTIME_BIN_RESOURCE_DIR: path.join(tmp, 'no-runtime-bin'),
  });
  const helperContents = path.join(
    tmp,
    'psh.app',
    'Contents',
    'Frameworks',
    'psh Helper (Renderer).app',
    'Contents',
  );
  const plistPath = path.join(helperContents, 'Info.plist');

  try {
    mkdirSync(helperContents, { recursive: true });
    writeFileSync(plistPath, plist.build({
      CFBundleName: 'Electron Helper (Renderer)',
      CFBundleDisplayName: 'psh Helper (Renderer)',
      CFBundleExecutable: 'psh Helper (Renderer)',
    }));

    await config.afterPack({
      electronPlatformName: 'darwin',
      arch: 3, // electron-builder Arch.arm64
      appOutDir: tmp,
      packager: {
        appInfo: {
          productName: 'psh',
          productFilename: 'psh',
        },
      },
    });

    const info = plist.parse(readFileSync(plistPath, 'utf8'));
    assert.equal(info.CFBundleName, 'psh Helper (Renderer)');
    assert.equal(info.CFBundleDisplayName, 'psh Helper (Renderer)');
    assert.equal(info.CFBundleExecutable, 'psh Helper (Renderer)');
    const updateConfig = readFileSync(
      path.join(tmp, 'psh.app', 'Contents', 'Resources', 'app-update.yml'),
      'utf8',
    );
    assert.match(updateConfig, /^provider: github$/m);
    assert.match(updateConfig, /^owner: "OWNER"$/m);
    assert.match(updateConfig, /^repo: "psh"$/m);
    assert.match(updateConfig, /^channel: "latest"$/m);
    assert.match(updateConfig, /^updaterCacheDirName: "psh-updater"$/m);
    assert.doesNotMatch(updateConfig, /token:/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('electron-builder writes the beta GitHub updater config', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'psh-beta-github-update-config-'));
  const config = loadConfig({
    ELECTRON_UPDATE_CHANNEL: 'beta',
    PSH_UPDATE_GITHUB_OWNER: 'example-org',
    PSH_DESKTOP_RUNTIME_BIN_RESOURCE_DIR: path.join(tmp, 'no-runtime-bin'),
  });

  try {
    await config.afterPack({
      electronPlatformName: 'win32',
      arch: 1, // electron-builder Arch.x64
      appOutDir: tmp,
      packager: { appInfo: { productName: 'pshBeta', productFilename: 'pshBeta' } },
    });

    const updateConfig = readFileSync(path.join(tmp, 'resources', 'app-update.yml'), 'utf8');
    assert.equal(
      updateConfig,
      [
        'provider: github',
        'owner: "example-org"',
        'repo: "psh-beta"',
        'channel: "beta"',
        'updaterCacheDirName: "pshBeta-updater"',
        '',
      ].join('\n'),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('electron-builder writes the opt-in beta gateway updater feed config', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'psh-beta-update-config-'));
  const config = loadConfig({
    ELECTRON_UPDATE_CHANNEL: 'beta',
    DESKTOP_UPDATE_GATEWAY_URL: 'https://gateway.example.test',
    PSH_DESKTOP_RUNTIME_BIN_RESOURCE_DIR: path.join(tmp, 'no-runtime-bin'),
  });

  try {
    await config.afterPack({
      electronPlatformName: 'win32',
      arch: 1, // electron-builder Arch.x64
      appOutDir: tmp,
      packager: {
        appInfo: {
          productName: 'pshBeta',
          productFilename: 'pshBeta',
        },
      },
    });

    const updateConfig = readFileSync(path.join(tmp, 'resources', 'app-update.yml'), 'utf8');
    assert.match(updateConfig, /^provider: generic$/m);
    assert.match(updateConfig, /^url: "https:\/\/gateway\.example\.test\/v1\/store\/desktop-updates\/beta"$/m);
    assert.match(updateConfig, /^channel: "beta"$/m);
    assert.match(updateConfig, /^updaterCacheDirName: "pshBeta-updater"$/m);
    assert.doesNotMatch(updateConfig, /token:/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('electron-builder points an opt-in psh Nightly gateway feed at its own track', async () => {
  // Nightly must never read beta*.yml: a pshBeta install offered a psh
  // Nightly bundle fails the macOS update signature check, and vice versa.
  const tmp = mkdtempSync(path.join(tmpdir(), 'psh-nightly-update-config-'));
  const config = loadConfig({
    RELEASE_CHANNEL: 'nightly',
    ELECTRON_UPDATE_CHANNEL: '',
    DESKTOP_UPDATE_GATEWAY_URL: 'https://gateway.example.test',
    PSH_DESKTOP_RUNTIME_BIN_RESOURCE_DIR: path.join(tmp, 'no-runtime-bin'),
  });

  try {
    assert.equal(config.productName, 'psh Nightly');
    await config.afterPack({
      electronPlatformName: 'win32',
      arch: 1, // electron-builder Arch.x64
      appOutDir: tmp,
      packager: {
        appInfo: {
          productName: 'psh Nightly',
          productFilename: 'psh Nightly',
        },
      },
    });

    const updateConfig = readFileSync(path.join(tmp, 'resources', 'app-update.yml'), 'utf8');
    assert.match(updateConfig, /^url: "https:\/\/gateway\.example\.test\/v1\/store\/desktop-updates\/nightly"$/m);
    assert.match(updateConfig, /^channel: "nightly"$/m);
    assert.match(updateConfig, /^updaterCacheDirName: "psh Nightly-updater"$/m);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('electron-builder opts macOS x64 packages into the separate gateway metadata', async () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'psh-x64-update-config-'));
  const config = loadConfig({
    PSH_VARIANT: 'prod',
    DESKTOP_UPDATE_GATEWAY_URL: 'http://localhost:8000',
    PSH_DESKTOP_RUNTIME_BIN_RESOURCE_DIR: path.join(tmp, 'no-runtime-bin'),
  });

  try {
    await config.afterPack({
      electronPlatformName: 'darwin',
      arch: 1, // electron-builder Arch.x64
      appOutDir: tmp,
      packager: {
        appInfo: {
          productName: 'psh',
          productFilename: 'psh',
        },
      },
    });

    const updateConfig = readFileSync(
      path.join(tmp, 'psh.app', 'Contents', 'Resources', 'app-update.yml'),
      'utf8',
    );
    assert.match(updateConfig, /^provider: generic$/m);
    assert.match(updateConfig, /^url: "http:\/\/localhost:8000\/v1\/store\/desktop-updates\/stable\?arch=x64"$/m);
    assert.match(updateConfig, /^channel: "latest"$/m);
    assert.match(updateConfig, /^updaterCacheDirName: "psh-updater"$/m);
    assert.equal(
      newUrlFromBase(
        'latest-mac.yml',
        newBaseUrl('https://gateway.example.test/v1/store/desktop-updates/stable?arch=x64'),
      ).href,
      'https://gateway.example.test/v1/store/desktop-updates/stable/latest-mac.yml?arch=x64',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('electron-builder ships the diagnostics launchers in the win package and nowhere else', () => {
  const config = loadConfig({ PSH_VARIANT: 'prod', ELECTRON_UPDATE_CHANNEL: '' });

  assert.equal(config.win.extraFiles.length, 1);
  const [payload] = config.win.extraFiles;
  assert.equal(payload.to, 'diagnostics');
  assert.equal(path.basename(payload.from), 'prod');
  assert.deepEqual(readdirSync(payload.from).sort(), [
    'README.txt',
    'psh-doctor.ps1',
    'psh-fix.ps1',
    'psh_doctor_diagnose.cmd',
    'psh_doctor_fix.cmd',
    'psh_doctor_restart.cmd',
    'psh_doctor_run.ps1',
    'psh_doctor_stop.cmd',
    'variant.cmd',
  ]);
  assert.match(readFileSync(path.join(payload.from, 'variant.cmd'), 'utf8'), /PSH_DOCTOR_VARIANT=prod/);

  // Windows-only, in all three senses: no platform-level override elsewhere, and
  // no top-level entry that would copy batch files into the mac and linux
  // packages.
  assert.equal(config.extraFiles, undefined);
  assert.equal(config.extraResources.find((entry) => entry.to === 'diagnostics'), undefined);
  assert.equal(config.mac.extraFiles, undefined);
  assert.equal(config.linux.extraFiles, undefined);
});

test('electron-builder bakes the beta variant into the diagnostics payload for beta builds', () => {
  const config = loadConfig({ ELECTRON_UPDATE_CHANNEL: 'beta', API_GATEWAY_URL: 'https://gateway.example.test' });

  assert.equal(config.productName, 'pshBeta');
  const [payload] = config.win.extraFiles;
  assert.equal(path.basename(payload.from), 'beta');
  assert.match(readFileSync(path.join(payload.from, 'variant.cmd'), 'utf8'), /PSH_DOCTOR_VARIANT=beta/);
  assert.match(readFileSync(path.join(payload.from, 'README.txt'), 'utf8'), /the "beta" variant/);
});

test('electron-builder diagnostics payload passes electron-builder schema validation', async () => {
  const config = loadConfig({ PSH_VARIANT: 'prod', ELECTRON_UPDATE_CHANNEL: '' });
  await assert.doesNotReject(validateConfiguration(config, { isEnabled: false, add() {} }));
});

test('electron-builder stages the diagnostics each platform can actually run', async () => {
  const win = mkdtempSync(path.join(tmpdir(), 'psh-diagnostics-win-'));
  const mac = mkdtempSync(path.join(tmpdir(), 'psh-diagnostics-mac-'));
  const linux = mkdtempSync(path.join(tmpdir(), 'psh-diagnostics-linux-'));
  try {
    const config = loadConfig({
      PSH_VARIANT: 'prod',
      ELECTRON_UPDATE_CHANNEL: '',
      PSH_DESKTOP_RUNTIME_BIN_RESOURCE_DIR: path.join(win, 'no-runtime-bin'),
    });
    const packager = { appInfo: { productName: 'psh', productFilename: 'psh' } };

    // Windows: the batch launchers beside the executable, and the POSIX scripts
    // nowhere near it.
    await config.afterPack({ electronPlatformName: 'win32', arch: 1, appOutDir: win, packager });
    assert.equal(existsSync(path.join(win, 'diagnostics', 'psh_doctor_diagnose.cmd')), true);
    assert.equal(existsSync(path.join(win, 'diagnostics', 'variant.cmd')), true);
    assert.equal(existsSync(path.join(win, 'diagnostics', 'psh_doctor_diagnose.sh')), false);
    // Still the runtime-bin hook's business, and it must not have been disturbed.
    assert.equal(existsSync(path.join(win, 'resources', 'app-update.yml')), true);

    // macOS: the shell entries under the bundle's Resources, where process.resourcesPath
    // points (diagnostics/macos, as launch.ts reads it), with the .command files Terminal opens.
    await config.afterPack({ electronPlatformName: 'darwin', arch: 3, appOutDir: mac, packager });
    const macDiag = path.join(mac, 'psh.app', 'Contents', 'Resources', 'diagnostics', 'macos');
    assert.equal(existsSync(path.join(macDiag, 'psh_doctor_diagnose.command')), true);
    assert.equal(existsSync(path.join(macDiag, 'psh-doctor.sh')), true);
    assert.equal(existsSync(path.join(macDiag, 'variant.env')), true);
    assert.equal(existsSync(path.join(macDiag, 'psh_doctor_diagnose.cmd')), false);
    assert.match(readFileSync(path.join(macDiag, 'variant.env'), 'utf8'), /^PSH_DOCTOR_VARIANT=prod$/m);
    // Terminal will not open a .command that is not executable.
    assert.notEqual(statSync(path.join(macDiag, 'psh_doctor_diagnose.command')).mode & 0o111, 0);

    // Linux: the same scripts, in the resources directory the AppImage and the deb
    // both mount.
    await config.afterPack({ electronPlatformName: 'linux', arch: 1, appOutDir: linux, packager });
    const linuxDiag = path.join(linux, 'resources', 'diagnostics', 'linux');
    assert.equal(existsSync(path.join(linuxDiag, 'psh_doctor_diagnose.sh')), true);
    assert.equal(existsSync(path.join(linuxDiag, 'psh_doctor_restart.sh')), true);
    assert.equal(existsSync(path.join(linuxDiag, 'variant.env')), true);
  } finally {
    rmSync(win, { recursive: true, force: true });
    rmSync(mac, { recursive: true, force: true });
    rmSync(linux, { recursive: true, force: true });
  }
});

test('electron-builder never embeds a release token in publish config', () => {
  const config = loadConfig({
    PSH_UPDATE_GITHUB_OWNER: 'example-org',
    PSH_UPDATE_GITHUB_REPO: 'psh',
    GH_TOKEN: 'test-token',
    GITHUB_TOKEN: 'test-token',
    API_GATEWAY_URL: 'https://gateway.example.test',
    PSH_DESKTOP_SECRETS_KEY: TEST_SECRETS_KEY,
  });

  assert.equal(config.publish[0].provider, 'github');
  assert.equal(config.publish[0].token, undefined);
  assert.doesNotMatch(JSON.stringify(config), /test-token/);
});

test('electron-builder no longer ships a bundled CLI', () => {
  const config = loadConfig({
    API_GATEWAY_URL: 'https://gateway.example.test',
    PSH_DESKTOP_SECRETS_KEY: TEST_SECRETS_KEY,
  });

  // CLI distribution is npm-only: the installer must not carry a second copy,
  // so no extraResources entry may target a `cli` directory.
  const cliResource = config.extraResources.find((resource) => resource.to === 'cli');
  assert.equal(cliResource, undefined, 'the installer must not bundle a CLI');
});
