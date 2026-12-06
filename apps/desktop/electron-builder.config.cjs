const fs = require('node:fs');
const path = require('node:path');
const plist = require('plist');
const { copyHostRuntimeBinary, runtimeBinArchName } = require('./scripts/host-runtime-binary.cjs');
const {
  prepareDesktopDiagnosticsPayload,
  prepareLinuxDiagnosticsPayload,
  prepareMacDiagnosticsPayload,
} = require('./scripts/desktop-diagnostics-payload.cjs');

function parseEnvValue(raw) {
  const value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function applyEnvFile(file) {
  const content = fs.readFileSync(file, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const assignment = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
    const equalsAt = assignment.indexOf('=');
    if (equalsAt <= 0) continue;

    const key = assignment.slice(0, equalsAt).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined) continue;

    process.env[key] = parseEnvValue(assignment.slice(equalsAt + 1));
  }
}

function loadInfraEnv() {
  const candidates = [
    process.env.CAIRNLY_INFRA_ENV ? path.resolve(process.env.CAIRNLY_INFRA_ENV) : null,
    path.resolve(__dirname, '..', '..', 'infra.env'),
  ].filter(Boolean);

  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    applyEnvFile(file);
    return file;
  }
  return null;
}

const explicitElectronUpdateChannel =
  process.env.ELECTRON_UPDATE_CHANNEL ||
  process.env.RELEASE_CHANNEL ||
  process.env.CHANNEL ||
  null;

loadInfraEnv();

// release.mjs packages the macOS architectures concurrently, one run per arch.
// Every config load rewrites the diagnostics payloads,
// so each run stages its own copy here; one shared copy could be packaged
// half-written while the other run rewrites it. Unset: <repo>/.generated.
const stagingDir = process.env.CAIRNLY_DESKTOP_STAGING_DIR
  ? path.resolve(process.env.CAIRNLY_DESKTOP_STAGING_DIR)
  : null;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function loadVariant() {
  const root = path.resolve(__dirname, '..');
  const channel = normalizeElectronUpdateChannel(
    explicitElectronUpdateChannel ||
      process.env.ELECTRON_UPDATE_CHANNEL ||
      process.env.RELEASE_CHANNEL ||
      process.env.CHANNEL,
  );
  const variantFile = process.env.CAIRNLY_VARIANT_FILE
    ? path.resolve(process.env.CAIRNLY_VARIANT_FILE)
    : path.join(root, channel === 'beta' ? 'variant.beta.json'
      : channel === 'nightly' ? 'variant.nightly.json'
      : 'variant.prod.json');
  const fallback = {
    ...(channel === 'nightly'
      ? {
          variant: 'nightly',
          appName: 'Cairnly Nightly',
          appId: 'com.cairnly.nightly',
          electronUpdateChannel: 'nightly',
        }
      : channel === 'beta'
      ? {
          variant: 'beta',
          appName: 'CairnlyBeta',
          appId: 'com.cairnly.beta',
          electronUpdateChannel: 'beta',
        }
      : {
          variant: 'prod',
          appName: 'Cairnly',
          appId: 'com.cairnly',
          electronUpdateChannel: 'latest',
        }),
  };
  if (!fs.existsSync(variantFile)) return fallback;
  return { ...fallback, ...readJson(variantFile) };
}

function normalizeElectronUpdateChannel(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw === 'stable' || raw === 'latest') return 'latest';
  if (raw === 'beta' || raw === 'nightly') return raw;
  throw new Error(`Unsupported Electron update channel: ${value}. Expected stable, beta, or nightly.`);
}

function resolveElectronUpdateChannel(variant) {
  return normalizeElectronUpdateChannel(
    explicitElectronUpdateChannel ||
      process.env.ELECTRON_UPDATE_CHANNEL ||
      process.env.RELEASE_CHANNEL ||
      process.env.CHANNEL ||
      variant.electronUpdateChannel,
  );
}

function desktopAppId(appId) {
  return appId.endsWith('.desktop') ? appId : `${appId}.desktop`;
}

// Windows NSIS one-click installers derive the install directory from the
// sanitized packaged package.json `name` — NOT from productName or appId — so
// channels sharing it install into the same %LOCALAPPDATA%\Programs\<name>
// and overwrite each other's resources. Stable must keep the original
// `cairnly-desktop-client`: in-the-wild installs live in that directory and the
// updater installs into it. Other channels append their variant suffix,
// mirroring the cairnly-cli / cairnly-cli-beta convention. Nightly becomes
// `cairnly-desktop-client-nightly`, so its install dir, uninstaller GUID scope,
// and updater install path are fully disjoint from stable and beta.
// macOS is unaffected (the bundle path comes from productName), and runtime
// identity is unaffected — configureAppIdentity() overrides app name,
// userData, and the single-instance-lock scope from the variant manifest
// before first use.
function desktopPackageName(variant) {
  return variant.variant === 'prod'
    ? 'cairnly-desktop-client'
    : `cairnly-desktop-client-${variant.variant}`;
}

function normalizeBaseUrl(value) {
  return String(value || '').replace(/\/+$/, '');
}

function joinUrl(baseUrl, relpath) {
  return `${normalizeBaseUrl(baseUrl)}/${String(relpath).replace(/^\/+/, '')}`;
}

// App updates come from GitHub Releases by default (electron-updater's
// `github` provider). The repository has no public GitHub remote yet, so the
// owner defaults to the placeholder `OWNER` (the same placeholder AGENTS.md
// uses for `OWNER/cairnly`); set the real one before shipping a release:
//
//   CAIRNLY_UPDATE_GITHUB_OWNER   repository owner (default: OWNER)
//   CAIRNLY_UPDATE_GITHUB_REPO    stable repository (default: cairnly)
//   CAIRNLY_UPDATE_GITHUB_REPO_BETA / CAIRNLY_UPDATE_GITHUB_REPO_NIGHTLY
//                             prerelease channel repositories
//                             (default: <stable repo>-beta / -nightly)
//
// CAIRNLY_GITHUB_RELEASE_OWNER / CAIRNLY_GITHUB_RELEASE_REPO are accepted as older
// spellings of the first two.
//
// Each channel is its own app (Cairnly, CairnlyBeta, Cairnly Nightly: different bundle ids
// and install directories), so each reads its own repository. electron-updater
// cannot keep them apart inside one repository: with prereleases allowed, a
// beta install takes whichever stable-or-beta tag is newest and would be
// offered the stable `Cairnly` bundle, and nightly versions carry `-beta.N` tags.
//
// Beta publishes GitHub prereleases. Nightly publishes ordinary releases in
// its own repository, because its `-beta.N` tags would never match the
// `nightly` channel through electron-updater's prerelease lookup; the updater
// reads its newest release (`/releases/latest`) and then `nightly*.yml`.
//
// The Cairnly Cloud gateway feed (`<gateway>/v1/store/desktop-updates/<track>`) is
// an explicit opt-in: set DESKTOP_UPDATE_GATEWAY_URL to package against it.
const GITHUB_UPDATE_OWNER_PLACEHOLDER = 'OWNER';
const GITHUB_UPDATE_REPO_DEFAULT = 'cairnly';

function firstEnv(...names) {
  for (const name of names) {
    const value = String(process.env[name] || '').trim();
    if (value) return value;
  }
  return '';
}

function githubUpdateRepository(channel) {
  const owner = firstEnv('CAIRNLY_UPDATE_GITHUB_OWNER', 'CAIRNLY_GITHUB_RELEASE_OWNER')
    || GITHUB_UPDATE_OWNER_PLACEHOLDER;
  const stableRepo = firstEnv('CAIRNLY_UPDATE_GITHUB_REPO', 'CAIRNLY_GITHUB_RELEASE_REPO')
    || GITHUB_UPDATE_REPO_DEFAULT;
  const repo = channel === 'latest'
    ? stableRepo
    : firstEnv(`CAIRNLY_UPDATE_GITHUB_REPO_${channel.toUpperCase()}`) || `${stableRepo}-${channel}`;
  return { owner, repo };
}

function resolveUpdateFeed(channel) {
  const gatewayBaseUrl = normalizeBaseUrl(firstEnv('DESKTOP_UPDATE_GATEWAY_URL'));
  if (gatewayBaseUrl) {
    return { provider: 'generic', gatewayBaseUrl };
  }
  return { provider: 'github', ...githubUpdateRepository(channel) };
}

function gatewayFeedUrl(feed, channel, context = null) {
  const track = channel === 'latest' ? 'stable' : channel;
  const feedUrl = joinUrl(feed.gatewayBaseUrl, `v1/store/desktop-updates/${track}`);
  const isMacX64 = context?.electronPlatformName === 'darwin'
    && runtimeBinArchName(context.arch) === 'x64';
  return isMacX64 ? `${feedUrl}?arch=x64` : feedUrl;
}

// electron-builder writes the `<channel>*.yml` updater metadata only when a
// publish provider is configured, so there always is one. `release.mjs` runs
// with `--publish never`; uploading is a separate, explicit step (see
// RELEASING.md). The token comes from GH_TOKEN at publish time and is never
// part of this config.
function resolvePublishConfig(feed, channel) {
  if (feed.provider === 'generic') {
    return {
      provider: 'generic',
      url: gatewayFeedUrl(feed, channel),
      channel,
    };
  }
  return {
    provider: 'github',
    owner: feed.owner,
    repo: feed.repo,
    channel,
    releaseType: channel === 'beta' ? 'prerelease' : 'release',
    publishAutoUpdate: true,
  };
}

function yamlScalar(value) {
  return JSON.stringify(String(value));
}

function packagedUpdateConfig(channel, context = null) {
  const appInfo = context?.packager?.appInfo;
  const appFilename = appInfo?.productFilename || appInfo?.sanitizedProductName || appInfo?.productName || loadVariant().appName;
  // Stable and beta share one package.json name, so electron-builder's default
  // cache name would collide. Derive it from the variant product filename.
  const updaterCacheDirName = `${appFilename}-updater`;
  const providerLines = updateFeed.provider === 'generic'
    ? ['provider: generic', `url: ${yamlScalar(gatewayFeedUrl(updateFeed, channel, context))}`]
    : ['provider: github', `owner: ${yamlScalar(updateFeed.owner)}`, `repo: ${yamlScalar(updateFeed.repo)}`];
  return [
    ...providerLines,
    `channel: ${yamlScalar(channel)}`,
    `updaterCacheDirName: ${yamlScalar(updaterCacheDirName)}`,
    '',
  ].join('\n');
}

function resourcesDirForContext(context) {
  const appInfo = context.packager.appInfo;
  const appFilename = appInfo.productFilename || appInfo.sanitizedProductName || appInfo.productName;
  if (context.electronPlatformName === 'darwin') {
    return path.join(context.appOutDir, `${appFilename}.app`, 'Contents', 'Resources');
  }
  return path.join(context.appOutDir, 'resources');
}

// Runs after electron-builder's own app-update.yml writer, so this is the file
// the packaged app reads: it pins the per-variant updater cache directory and,
// for the gateway feed, the Intel Mac `?arch=x64` query.
function writePackagedUpdateConfig(context) {
  const resourcesDir = resourcesDirForContext(context);
  fs.mkdirSync(resourcesDir, { recursive: true });
  fs.writeFileSync(path.join(resourcesDir, 'app-update.yml'), packagedUpdateConfig(channel, context));
}

async function patchMacHelperBundleNames(context) {
  if (context.electronPlatformName !== 'darwin') return;

  const appInfo = context.packager.appInfo;
  const appFilename = appInfo.productFilename || appInfo.sanitizedProductName || appInfo.productName;
  const frameworksPath = path.join(context.appOutDir, `${appFilename}.app`, 'Contents', 'Frameworks');
  if (!fs.existsSync(frameworksPath)) return;

  for (const entry of fs.readdirSync(frameworksPath)) {
    if (!entry.startsWith(`${appFilename} Helper`) || !entry.endsWith('.app')) continue;

    const plistPath = path.join(frameworksPath, entry, 'Contents', 'Info.plist');
    if (!fs.existsSync(plistPath)) continue;

    const info = plist.parse(fs.readFileSync(plistPath, 'utf8'));
    const helperName = entry.slice(0, -'.app'.length);
    if (info.CFBundleName === helperName) continue;

    info.CFBundleName = helperName;
    fs.writeFileSync(plistPath, plist.build(info));
  }
}

// Belt and braces for the Windows diagnostics payload. The primary wiring is
// `win.extraFiles` below; this hook re-stages the same folder into the assembled
// app directory, which is the same pattern copyHostRuntimeBinary uses, so the
// launchers survive even if a platform-level extraFiles entry is ever ignored.
// A flat copy of a flat folder: no recursion, and nothing here depends on the
// Node version inside the packaging container.
function copyDiagnosticsPayload(context) {
  const platform = context.electronPlatformName;
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const isLinux = platform === 'linux';
  if (!isWin && !isMac && !isLinux) return;

  // Windows gets the launchers beside the executable, where the user can find
  // them without a shortcut; macOS and Linux get their own platform's shell set
  // in a diagnostics/<platform> subdirectory of the resources directory, which
  // is what process.resourcesPath resolves to. extraResources would have said
  // this declaratively, but a platform-level array there can replace the shared
  // one and take runtime-bootstrap down with it, so the copy happens here where
  // the platform is known.
  const payload = isWin
    ? diagnosticsPayload
    : isMac ? macDiagnosticsPayload : linuxDiagnosticsPayload;
  const destDir = isWin
    ? path.join(context.appOutDir, 'diagnostics')
    : path.join(resourcesDirForContext(context), payload.to);

  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(payload.from, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const dest = path.join(destDir, entry.name);
    fs.copyFileSync(path.join(payload.from, entry.name), dest);
    // A .command without its executable bit is not something Terminal will open.
    if (!isWin) fs.chmodSync(dest, 0o755);
  }
  console.log(`[electron-builder] staged ${isWin ? 'Windows' : isMac ? 'macOS' : 'Linux'} diagnostics -> ${destDir}`);
}

async function afterPack(context) {
  await patchMacHelperBundleNames(context);
  writePackagedUpdateConfig(context);
  copyDiagnosticsPayload(context);
  // Bundle ONLY the arch being packed plus its manifest. Runs per-arch,
  // so a single electron-builder invocation that builds e.g. mac arm64+x64 lays
  // down the matching binary in each package instead of all ~312 MB of every
  // platform. resolveRuntimeBinary() reads this manifest at runtime and finds
  // the one binary present for the host platformKey.
  copyHostRuntimeBinary({
    sourceRuntimeBinDir: runtimeBinResourceDir,
    destResourcesDir: resourcesDirForContext(context),
    platform: context.electronPlatformName,
    arch: context.arch,
    log: (message) => console.log(`[electron-builder] ${message}`),
    required: process.env.CAIRNLY_DESKTOP_REQUIRE_RUNTIME_BIN === '1',
  });
}

const variant = loadVariant();
const channel = resolveElectronUpdateChannel(variant);
const updateFeed = resolveUpdateFeed(channel);
const publish = resolvePublishConfig(updateFeed, channel);
const signingRequired = process.env.RELEASE_SIGNING_REQUIRED === '1';
// The payload module picks its .generated paths unless a run stages its own.
const diagnosticsDestDir = (name) => (stagingDir
  ? { destDir: path.join(stagingDir, 'desktop-diagnostics', name) }
  : {});
// Windows only: the offline diagnostics launchers and the scripts they drive,
// staged here so `win.extraFiles` below is a plain path. The variant is baked
// into the payload because cairnly-fix.ps1 defaults -Variant to beta.
const diagnosticsPayload = prepareDesktopDiagnosticsPayload({
  variant: variant.variant,
  appName: variant.appName,
  ...diagnosticsDestDir(variant.variant),
});
// macOS and Linux: the same three scenarios as shell scripts, each platform's
// set staged into its own subdirectory of the package resources (diagnostics/
// macos, diagnostics/linux) so an install carries exactly the behaviour that
// matches it.
const macDiagnosticsPayload = prepareMacDiagnosticsPayload({
  variant: variant.variant,
  appName: variant.appName,
  ...diagnosticsDestDir(`${variant.variant}-macos`),
});
const linuxDiagnosticsPayload = prepareLinuxDiagnosticsPayload({
  variant: variant.variant,
  appName: variant.appName,
  ...diagnosticsDestDir(`${variant.variant}-linux`),
});

// Per-platform target architectures. A comma-separated env override (e.g.
// `CAIRNLY_MAC_ARCH=arm64,x64`) wins; otherwise we fall back to the defaults below.
// Desktop runtime executable support is mac arm64+x64, linux arm64+x64, and
// Windows x64. Windows ARM64 is intentionally not built in this phase.
function commaList(envName, fallback) {
  const raw = (process.env[envName] || '').trim();
  return raw ? raw.split(',').map((value) => value.trim()).filter(Boolean) : fallback;
}

function archList(envName, fallback) {
  return commaList(envName, fallback);
}

function targetList(envName, fallback, supported) {
  const targets = commaList(envName, fallback);
  const unsupported = targets.filter((target) => !supported.has(target));
  if (unsupported.length > 0) {
    throw new Error(
      `Unsupported ${envName} value(s): ${unsupported.join(', ')}. `
      + `Expected one or more of: ${Array.from(supported).join(', ')}.`,
    );
  }
  return targets;
}
const macArches = archList('CAIRNLY_MAC_ARCH', ['arm64', 'x64']);
const winArches = archList('CAIRNLY_WIN_ARCH', ['x64']);
const linuxArches = archList('CAIRNLY_LINUX_ARCH', ['x64', 'arm64']);
const macTargets = targetList('CAIRNLY_MAC_TARGETS', ['dmg', 'zip'], new Set(['dmg', 'zip']));
// Source dir holding the per-platform runtime binaries + manifest.json. We do
// NOT bundle the whole dir (all platforms, ~312 MB) into every installer — the
// `afterPack` hook copies only the host-arch binary plus its manifest. CI
// manifests may point at the canonical cross-platform artifact manifest for
// consumers that need another platform.
const runtimeBinResourceDir = process.env.CAIRNLY_DESKTOP_RUNTIME_BIN_RESOURCE_DIR
  ? path.resolve(process.env.CAIRNLY_DESKTOP_RUNTIME_BIN_RESOURCE_DIR)
  : path.resolve(__dirname, '..', '..', 'packages', 'runtime-bindings', 'runtime-bin');

module.exports = {
  appId: desktopAppId(variant.appId),
  productName: variant.appName,
  // Keep both installer identity and the Wayland shortcut portal channel-specific.
  extraMetadata: {
    name: desktopPackageName(variant),
    desktopName: desktopAppId(variant.appId),
  },
  protocols: [
    {
      name: `${variant.appName} Workspace`,
      schemes: [desktopAppId(variant.appId)],
      role: 'Editor',
    },
  ],
  directories: {
    // A concurrent per-arch run writes its own <channel>-mac.yml; release.mjs
    // merges the runs back into release/.
    output: process.env.CAIRNLY_DESKTOP_RELEASE_DIR || 'release',
  },
  // node-pty 1.2.x is N-API and ships prebuilt binaries for every platform under
  // `prebuilds/<platform>-<arch>/`. We never want a host-only `build/Release`
  // (produced by node-pty's own install script for the build host) to leak into
  // a different platform's package — exclude it so the runtime loader falls
  // through to the correct `prebuilds/<platform>-<arch>/` binary.
  files: [
    'out/**/*',
    'resources/icon.png',
    'resources/tray-dark.png',
    'resources/tray-dark@2x.png',
    'resources/tray-light.png',
    'resources/tray-light@2x.png',
    'node_modules/node-pty/**/*',
    '!node_modules/node-pty/build/**/*',
    '!node_modules/cairnly-runtime-bindings/runtime-bin/**',
    'package.json',
  ],
  // node-pty ships all-platform N-API prebuilts, so electron-builder must not
  // rebuild it (it cannot cross-compile and would clobber the prebuilts).
  npmRebuild: false,
  // Unpack node-pty so its Windows ConPTY/winpty agents (conpty.dll,
  // OpenConsole.exe, winpty-agent.exe, winpty.dll, conpty_console_list.node)
  // and every `.node` are real files on disk, not trapped inside the asar.
  asarUnpack: [
    '**/node_modules/node-pty/**',
  ],
  extraResources: [
    {
      from: process.env.CAIRNLY_RUNTIME_BOOTSTRAP_RESOURCE_DIR || '../../packages/runtime-bindings/scripts/runtime-bootstrap',
      to: 'runtime-bootstrap',
      // Constraints only — consumed by the LOCAL packaged runtime
      // (lifecycle/runtime-constraints.ts). SSH remotes are provisioned by
      // streaming the PyApp runtime binary over SSH; no installer script ships.
      filter: [
        'runtime-constraints-minimal.txt',
        'runtime-constraints-lazy-document-tools.txt',
        'runtime-constraints.txt',
      ],
    },
    {
      from: '../../release/prereqs.lock.json',
      to: 'prereqs.lock.json',
    },
  ],
  publish: [publish],
  afterPack,
  generateUpdatesFilesForAllChannels: process.env.ELECTRON_GENERATE_ALL_CHANNELS === '1',
  mac: {
    category: 'public.app-category.developer-tools',
    hardenedRuntime: true,
    gatekeeperAssess: false,
    entitlements: 'entitlements.mac.plist',
    entitlementsInherit: 'entitlements.mac.plist',
    forceCodeSigning: signingRequired,
    target: macTargets.map((target) => ({ target, arch: macArches })),
    // macOS-specific, and it has to be: macOS does not mask or round app
    // icons, so the shape in the .icns is the shape the Dock draws. The
    // full-bleed master used for Windows renders there as a hard square tile
    // beside every other app's rounded one. `resources/icon-mac.png` is that
    // master inset into Apple's icon grid (824 body in a 1024 canvas, rounded,
    // transparent margins) and is generated from it by
    // `scripts/make-mac-icon.py`, so the two cannot drift apart.
    icon: 'resources/icon-mac.png',
    extendInfo: {
      CFBundleDocumentTypes: [
        {
          CFBundleTypeName: `${variant.appName} Workspace`,
          CFBundleTypeRole: 'Editor',
          LSHandlerRank: 'Alternate',
          LSItemContentTypes: ['public.folder'],
        },
      ],
    },
  },
  win: {
    forceCodeSigning: signingRequired,
    artifactName: '${productName}-Setup-${version}.${ext}',
    // Tie update-signature verification to signing: unsigned cross-builds must
    // not block NSIS auto-update on a missing Authenticode signature. Signed
    // releases (RELEASE_SIGNING_REQUIRED=1) keep verification on.
    verifyUpdateCodeSignature: signingRequired,
    target: [{ target: 'nsis', arch: winArches }],
    // Full-bleed on purpose. Windows applies no mask either, but unlike macOS
    // its convention is square edge-to-edge artwork, so the master is already
    // right here and must not be rounded to match the mac one.
    icon: 'resources/icon.png',
    // extraFiles lands beside the executable, i.e. in <install dir>, where the
    // user can find the launchers without a shortcut - and where they still work
    // when the app itself will not start. Windows-only on purpose: the mac and
    // linux packages have no use for batch files.
    extraFiles: [diagnosticsPayload],
  },
  nsis: {
    // Migration guard (preInit): pre-fix beta installs recorded the shared
    // stable install dir in the registry, which upgrades would otherwise
    // reuse — see build/installer.nsh. Bare filename: it resolves directly
    // in the build-resources dir (desktop/build); a 'build/'-prefixed path
    // would only work through getResource's projectDir fallback.
    include: 'installer.nsh',
  },
  linux: {
    // `.deb` requires package metadata (homepage comes from package.json;
    // maintainer + category are set here) — AppImage doesn't, but deb errors
    // without them.
    maintainer: 'Cairnly <noreply@example.com>',
    category: 'Development',
    mimeTypes: ['inode/directory'],
    target: [
      { target: 'AppImage', arch: linuxArches },
      { target: 'deb', arch: linuxArches },
    ],
    icon: 'resources/icon.png',
  },
  // Pre-fix non-stable debs shipped under the stable package name and own the
  // same /opt/<productName> paths; without Replaces, dpkg aborts the upgrade
  // to the renamed package with a file conflict against cairnly-desktop-client.
  // Nightly debs (cairnly-desktop-client-nightly) need the same Replaces escape
  // hatch if a machine ever had a pre-fix nightly installed under the stable
  // name — harmless when it never did.
  deb: variant.variant === 'prod'
    ? undefined
    : { fpm: ['--replaces', 'cairnly-desktop-client'] },
};
