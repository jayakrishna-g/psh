#!/usr/bin/env node

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const PATHS = {
  version: join(ROOT, 'VERSION'),
  cliPackage: join(ROOT, 'apps', 'cli', 'package.json'),
  runtimeBindingsPackage: join(ROOT, 'packages', 'runtime-bindings', 'package.json'),
  desktopPackage: join(ROOT, 'apps', 'desktop', 'package.json'),
  vscodePackage: join(ROOT, 'apps', 'vscode-extension', 'package.json'),
  runtimePyproject: join(ROOT, 'apps', 'runtime', 'pyproject.toml'),
  sdkPyproject: join(ROOT, 'packages', 'cairnly-sdk', 'pyproject.toml'),
  sdkInit: join(ROOT, 'packages', 'cairnly-sdk', 'cairnly_sdk', '__init__.py'),
  runtimeBindingsConstraints: join(ROOT, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap', 'runtime-constraints.txt'),
};

const SCHEDULED_RELEASE_DAYS = new Set([5]); // Friday
const DAY_MS = 24 * 60 * 60 * 1000;

function readCurrentVersion() {
  return readFileSync(PATHS.version, 'utf8').trim();
}

function releaseDateValue(value = new Date()) {
  if (value instanceof Date) {
    return new Date(value.getFullYear(), value.getMonth(), value.getDate());
  }

  const raw = String(value || '').trim();
  const match = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!match) {
    throw new Error(`Invalid release date: ${value}. Expected YYYY-MM-DD.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw new Error(`Invalid release date: ${value}.`);
  }
  return date;
}

function releaseDateParts(value = new Date()) {
  const date = releaseDateValue(value);
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
  };
}

function dateMinor(value = new Date()) {
  const { month, day } = releaseDateParts(value);
  return Number(`${month}${String(day).padStart(2, '0')}`);
}

function dateVersion(value = new Date()) {
  const { year } = releaseDateParts(value);
  return `${year % 100}.${dateMinor(value)}.0`;
}

function isoReleaseDate(value = new Date()) {
  const { year, month, day } = releaseDateParts(value);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addDays(value, days) {
  return new Date(releaseDateValue(value).getTime() + days * DAY_MS);
}

function isScheduledReleaseDate(value = new Date()) {
  return SCHEDULED_RELEASE_DAYS.has(releaseDateValue(value).getDay());
}

function nextScheduledReleaseDate(value = new Date(), options = {}) {
  const start = releaseDateValue(value);
  const startOffset = options.strictlyAfter ? 1 : 0;
  for (let offset = startOffset; offset <= startOffset + 7; offset += 1) {
    const candidate = addDays(start, offset);
    if (isScheduledReleaseDate(candidate)) {
      return candidate;
    }
  }
  throw new Error('Unable to resolve next scheduled release date.');
}

function isTruthy(value) {
  return ['1', 'true', 'yes', 'y'].includes(String(value || '').trim().toLowerCase());
}

function normalizeReleaseChannel(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw === 'stable' || raw === 'latest') {
    return { releaseChannel: 'stable', electronUpdateChannel: 'latest' };
  }
  if (raw === 'beta') {
    return { releaseChannel: 'beta', electronUpdateChannel: 'beta' };
  }
  if (raw === 'nightly') {
    // Nightly is a distinct desktop identity (Cairnly Nightly) with its own
    // updater feed (nightly*.yml); it keeps the beta version line.
    return { releaseChannel: 'nightly', electronUpdateChannel: 'nightly' };
  }
  throw new Error(`Unsupported release channel: ${value}. Expected stable, beta, or nightly.`);
}

// Release channels whose builds carry prerelease (YY.MDD.0-beta.N) versions.
function usesPrereleaseVersions(channel) {
  return normalizeReleaseChannel(channel).releaseChannel !== 'stable';
}

// Nightly builds live in beta's artifact storage namespace (same bucket
// prefix, same CI version counter); only their updater metadata prefix
// (nightly*.yml) and app identity differ.
function artifactStorageChannel(channel) {
  const { electronUpdateChannel } = normalizeReleaseChannel(channel);
  return electronUpdateChannel === 'nightly' ? 'beta' : electronUpdateChannel;
}

// electron-updater metadata for any channel: latest*.yml, beta*.yml, nightly*.yml.
const UPDATE_METADATA_FILE_PATTERN = /^(?:latest|beta|nightly).*\.ya?ml$/i;

function parseReleaseVersion(value) {
  const raw = String(value || '').trim();
  let match = raw.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (match) {
    return {
      raw,
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      prerelease: null,
      prereleaseNumber: null,
    };
  }

  match = raw.match(/^(\d+)\.(\d+)\.(\d+)-beta\.(\d+)$/);
  if (match) {
    return {
      raw,
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      prerelease: 'beta',
      prereleaseNumber: Number(match[4]),
    };
  }

  match = raw.match(/^(\d+)\.(\d+)\.(\d+)b(\d+)$/);
  if (match) {
    return {
      raw,
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      prerelease: 'beta',
      prereleaseNumber: Number(match[4]),
    };
  }

  throw new Error(`Unsupported version: ${value}. Expected x.y.z, x.y.z-beta.N, or x.y.zbN.`);
}

function stableVersion(parts) {
  return `${parts.major}.${parts.minor}.${parts.patch}`;
}

function isPrereleaseVersion(value) {
  return parseReleaseVersion(value).prerelease !== null;
}

function nextBetaNumber(currentVersion, baseVersion) {
  try {
    const current = parseReleaseVersion(currentVersion);
    if (current.prerelease === 'beta' && stableVersion(current) === baseVersion) {
      return current.prereleaseNumber + 1;
    }
  } catch {
    // Ignore legacy/non-release versions when deriving the next date-based beta.
  }
  return 1;
}

function normalizeBetaNumber(value, label = 'betaNumber') {
  const raw = String(value ?? '').trim();
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${label} must be a positive integer, got ${value}.`);
  }
  const number = Number(raw);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${label} must be a positive safe integer, got ${value}.`);
  }
  return number;
}

function assertHotfixNumber(hotfixNumber) {
  if (!Number.isInteger(hotfixNumber) || hotfixNumber < 1 || hotfixNumber > 99) {
    throw new Error(`Hotfix number ${hotfixNumber} is out of range. Expected 1-99.`);
  }
}

function hotfixVersion(value, hotfixNumber) {
  assertHotfixNumber(hotfixNumber);
  const { year } = releaseDateParts(value);
  return `${year % 100}.${dateMinor(value)}.${hotfixNumber}`;
}

function nextHotfixNumber(currentVersion, releaseDate) {
  const { year } = releaseDateParts(releaseDate);
  const minor = dateMinor(releaseDate);
  try {
    const current = parseReleaseVersion(currentVersion);
    if (
      current.prerelease === null
      && current.major === year % 100
      && current.minor === minor
    ) {
      return current.patch + 1;
    }
  } catch {
    // Ignore legacy/non-release versions when deriving the next date-based hotfix.
  }
  return 1;
}

function toPep440Version(value) {
  const parts = parseReleaseVersion(value);
  if (parts.prerelease === 'beta') {
    return `${parts.major}.${parts.minor}.${parts.patch}b${parts.prereleaseNumber}`;
  }
  return stableVersion(parts);
}

const VSCODE_COMMANDS = [
  ['focusSidebar', 'Focus Sidebar'],
  ['askCairnly', 'Ask Cairnly'],
  ['explainSelection', 'Explain Selection'],
  ['fixThis', 'Fix This'],
  ['login', 'Login'],
  ['newChat', 'New Chat'],
  ['restartRuntime', 'Restart Runtime'],
  ['summarizeFile', 'Summarize File'],
  ['writeTests', 'Write Tests'],
];

function vscodeExtensionMetadataForChannel(channel) {
  const releaseChannel = normalizeReleaseChannel(channel).releaseChannel;
  const beta = releaseChannel === 'beta';
  const nightly = releaseChannel === 'nightly';
  const commandPrefix = nightly ? 'cairnlyNightly' : beta ? 'cairnlyBeta' : 'cairnly';
  const titlePrefix = nightly ? 'Cairnly Nightly' : beta ? 'Cairnly Beta' : 'Cairnly';
  const packageName = nightly
    ? 'cairnly-vscode-extension-nightly'
    : beta ? 'cairnly-vscode-extension-beta' : 'cairnly-vscode-extension';

  return {
    packageName,
    displayName: nightly ? 'Cairnly Nightly' : beta ? 'Cairnly Beta' : 'Cairnly Local Runtime',
    activityBarId: commandPrefix,
    activityBarTitle: titlePrefix,
    sidebarViewId: `${commandPrefix}.sidebar`,
    sidebarViewName: nightly ? 'Local Runtime Nightly' : beta ? 'Local Runtime Beta' : 'Local Runtime',
    commandPrefix,
    titlePrefix,
    commands: Object.fromEntries(
      VSCODE_COMMANDS.map(([key, label]) => [key, {
        command: `${commandPrefix}.${key}`,
        title: `${titlePrefix}: ${label}`,
      }]),
    ),
  };
}

function vscodeVsixFilename(packageName, version) {
  return `${packageName}-${version}.vsix`;
}

function resolveReleaseVersions(options = {}) {
  if (options.version || options.baseVersion) {
    throw new Error('Manual version overrides are not supported. Versions are derived from release date, channel, and current VERSION.');
  }
  const channel = normalizeReleaseChannel(options.channel || 'stable');
  if (options.betaNumber !== undefined && channel.releaseChannel !== 'beta' && channel.releaseChannel !== 'nightly') {
    throw new Error('betaNumber can only be used for beta release versions.');
  }
  const currentVersion = options.currentVersion || readCurrentVersion();
  const runDate = releaseDateValue(options.releaseDate || process.env.RELEASE_DATE || new Date());
  const scheduledToday = isScheduledReleaseDate(runDate);
  const hotfix = options.hotfix ?? isTruthy(process.env.RELEASE_HOTFIX || process.env.CAIRNLY_RELEASE_HOTFIX);
  const useRunDateForBeta = options.useRunDateForBeta === true;
  const targetDate = (channel.releaseChannel === 'beta' || channel.releaseChannel === 'nightly') && !useRunDateForBeta
    ? nextScheduledReleaseDate(runDate, { strictlyAfter: scheduledToday })
    : runDate;
  if (channel.releaseChannel === 'stable' && !scheduledToday && !hotfix) {
    throw new Error(
      `Stable releases are scheduled for Friday; ${isoReleaseDate(runDate)} is not a release day. `
      + 'Pass --hotfix for an urgent production fix.',
    );
  }
  const datedVersion = parseReleaseVersion(dateVersion(targetDate));

  let version;
  let baseVersion;
  let betaNumber;
  let hotfixNumber = null;

  if (channel.releaseChannel === 'stable') {
    if (hotfix) {
      hotfixNumber = nextHotfixNumber(currentVersion, runDate);
      version = hotfixVersion(runDate, hotfixNumber);
      baseVersion = stableVersion(datedVersion);
    } else {
      version = stableVersion(datedVersion);
      baseVersion = version;
    }
    betaNumber = null;
  } else {
    // beta and nightly share the beta version line (and CI's build counter):
    // nightly differs in app identity and update feed, not version scheme.
    // Nightly builds publish `26.515.0-beta.N` as `Cairnly Nightly`.
    baseVersion = stableVersion(datedVersion);
    betaNumber = options.betaNumber !== undefined
      ? normalizeBetaNumber(options.betaNumber)
      : nextBetaNumber(currentVersion, baseVersion);
    version = `${baseVersion}-beta.${betaNumber}`;
  }

  const pythonNormalizedVersion = toPep440Version(version);
  // Per-channel CLI npm-package name + on-PATH binary. Stable ships
  // `cairnly-cli` with `bin.cairnly`; beta ships `cairnly-cli-beta` with `bin["cairnly-beta"]`
  // so a user with both installed gets two non-colliding binaries on PATH.
  // `applyReleaseVersions` writes these into `cli/package.json` before
  // publish runs.
  const cliPackageName = channel.releaseChannel === 'nightly'
    ? 'cairnly-cli-nightly'
    : channel.releaseChannel === 'beta' ? 'cairnly-cli-beta' : 'cairnly-cli';
  const cliBinaryName = channel.releaseChannel === 'nightly'
    ? 'cairnly-nightly'
    : channel.releaseChannel === 'beta' ? 'cairnly-beta' : 'cairnly';
  const vscodeExtension = vscodeExtensionMetadataForChannel(channel.releaseChannel);
  return {
    releaseChannel: channel.releaseChannel,
    electronUpdateChannel: channel.electronUpdateChannel,
    npmDistTag: channel.electronUpdateChannel,
    releaseType: hotfix ? 'hotfix' : channel.releaseChannel,
    runDate: isoReleaseDate(runDate),
    targetReleaseDate: isoReleaseDate(targetDate),
    scheduledRelease: isScheduledReleaseDate(targetDate),
    hotfix,
    version,
    baseVersion,
    dateVersion: stableVersion(datedVersion),
    npmVersion: version,
    electronVersion: version,
    pythonPackageVersion: pythonNormalizedVersion,
    pythonNormalizedVersion,
    pythonNormalizedPackageVersion: pythonNormalizedVersion,
    runtimeVersion: version,
    runtimePackageVersion: pythonNormalizedVersion,
    sdkVersion: pythonNormalizedVersion,
    cliVersion: version,
    cliPackageName,
    cliBinaryName,
    desktopVersion: version,
    vscodeVersion: version,
    vscodePackageName: vscodeExtension.packageName,
    vscodeVsixFilename: vscodeVsixFilename(vscodeExtension.packageName, version),
    gitTag: `v${version}`,
    betaNumber,
    hotfixNumber,
  };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

// Workspace edges (`workspace:*`) stay as they are: pnpm links the local
// package, and `pnpm pack` writes the exact version into the published
// manifest. Only a pinned registry version is rewritten.
function pinRuntimeBindings(pkg, version) {
  for (const dependencyField of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const spec = pkg[dependencyField]?.['cairnly-runtime-bindings'];
    if (spec && !spec.startsWith('workspace:')) {
      pkg[dependencyField]['cairnly-runtime-bindings'] = version;
    }
  }
}

function updatePackageJson(path, version, dependencyVersion = null) {
  const pkg = readJson(path);
  pkg.version = version;
  if (dependencyVersion) pinRuntimeBindings(pkg, dependencyVersion);
  writeJson(path, pkg);
}

function replaceOrThrow(path, pattern, replacement) {
  const before = readFileSync(path, 'utf8');
  if (!pattern.test(before)) {
    throw new Error(`No matching version text found in ${path}`);
  }
  const after = before.replace(pattern, replacement);
  if (after !== before) {
    writeFileSync(path, after);
  }
}

function updateVscodePackageJson(path, resolved) {
  const pkg = readJson(path);
  const metadata = vscodeExtensionMetadataForChannel(resolved.releaseChannel);
  const commands = VSCODE_COMMANDS.map(([key]) => metadata.commands[key]);

  pkg.name = metadata.packageName;
  pkg.displayName = metadata.displayName;
  pkg.version = resolved.version;
  if (resolved.version) pinRuntimeBindings(pkg, resolved.version);
  pkg.activationEvents = [
    `onView:${metadata.sidebarViewId}`,
    ...commands.map((entry) => `onCommand:${entry.command}`),
  ];
  pkg.contributes = {
    ...(pkg.contributes || {}),
    viewsContainers: {
      activitybar: [
        {
          id: metadata.activityBarId,
          title: metadata.activityBarTitle,
          icon: 'resources/activitybar.svg',
        },
      ],
    },
    views: {
      [metadata.activityBarId]: [
        {
          type: 'webview',
          id: metadata.sidebarViewId,
          name: metadata.sidebarViewName,
        },
      ],
    },
    commands,
  };
  writeJson(path, pkg);
}

function applyReleaseVersions(resolved) {
  const version = resolved.version;
  const pythonVersion = resolved.pythonPackageVersion || resolved.pythonNormalizedVersion;
  const cliPackageName = resolved.cliPackageName || 'cairnly-cli';
  const cliBinaryName = resolved.cliBinaryName || 'cairnly';
  writeFileSync(PATHS.version, `${version}\n`);
  // CLI: also rewrite `name` and `bin` so stable publishes as `cairnly-cli`
  // (binary `cairnly`) and beta publishes as `cairnly-cli-beta` (binary `cairnly-beta`).
  // The `bin` map is a single-entry object whose key drives the on-PATH
  // binary name `npm install -g` creates.
  {
    const pkg = readJson(PATHS.cliPackage);
    pkg.version = version;
    pkg.name = cliPackageName;
    pkg.bin = { [cliBinaryName]: './dist/index.js' };
    pinRuntimeBindings(pkg, version);
    writeJson(PATHS.cliPackage, pkg);
  }
  updatePackageJson(PATHS.runtimeBindingsPackage, version);
  updatePackageJson(PATHS.desktopPackage, version, version);
  updateVscodePackageJson(PATHS.vscodePackage, resolved);
  replaceOrThrow(PATHS.runtimePyproject, /^version = ".*"$/m, `version = "${pythonVersion}"`);
  replaceOrThrow(
    PATHS.runtimePyproject,
    /"cairnly-sdk\[([^"]+)\](==[^"]*)?"/,
    (_match, extras) => `"cairnly-sdk[${extras}]==${pythonVersion}"`,
  );
  replaceOrThrow(PATHS.sdkPyproject, /^version = ".*"$/m, `version = "${pythonVersion}"`);
  replaceOrThrow(PATHS.sdkInit, /^__version__ = ".*"$/m, `__version__ = "${pythonVersion}"`);
  return [
    PATHS.version,
    PATHS.cliPackage,
    PATHS.runtimeBindingsPackage,
    PATHS.desktopPackage,
    PATHS.vscodePackage,
    PATHS.runtimePyproject,
    PATHS.sdkPyproject,
    PATHS.sdkInit,
  ];
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function formatEnv(resolved) {
  return [
    ['RELEASE_CHANNEL', resolved.releaseChannel],
    ['RELEASE_TYPE', resolved.releaseType],
    ['RELEASE_RUN_DATE', resolved.runDate],
    ['TARGET_RELEASE_DATE', resolved.targetReleaseDate],
    ['RELEASE_HOTFIX', resolved.hotfix ? '1' : '0'],
    ['ELECTRON_UPDATE_CHANNEL', resolved.electronUpdateChannel],
    ['NPM_DIST_TAG', resolved.npmDistTag],
    ['VERSION', resolved.version],
    ['NPM_VERSION', resolved.npmVersion],
    ['PYTHON_PACKAGE_VERSION', resolved.pythonPackageVersion],
    ['PYTHON_NORMALIZED_PACKAGE_VERSION', resolved.pythonNormalizedPackageVersion],
    ['CAIRNLY_RUNTIME_VERSION', resolved.runtimeVersion],
    ['CAIRNLY_RUNTIME_PACKAGE_VERSION', resolved.runtimePackageVersion],
    ['CAIRNLY_SDK_VERSION', resolved.sdkVersion],
    ['RELEASE_TAG', resolved.gitTag],
  ].map(([key, value]) => `export ${key}=${shellQuote(value)}`).join('\n');
}

function parseArgs(argv) {
  const args = {
    channel: null,
    releaseDate: null,
    hotfix: false,
    json: false,
    env: false,
    apply: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--channel') args.channel = argv[++index];
    else if (value.startsWith('--channel=')) args.channel = value.slice('--channel='.length);
    else if (value === '--date' || value === '--release-date') args.releaseDate = argv[++index];
    else if (value.startsWith('--date=')) args.releaseDate = value.slice('--date='.length);
    else if (value.startsWith('--release-date=')) args.releaseDate = value.slice('--release-date='.length);
    else if (value === '--hotfix') args.hotfix = true;
    else if (value === '--json') args.json = true;
    else if (value === '--env') args.env = true;
    else if (value === '--apply') args.apply = true;
    else throw new Error(`Unknown argument: ${value}`);
  }
  return args;
}

function printSummary(resolved, appliedPaths = []) {
  console.log(`channel: ${resolved.releaseChannel} (electron: ${resolved.electronUpdateChannel}, npm tag: ${resolved.npmDistTag})`);
  console.log(`version: ${resolved.version}`);
  console.log(`python normalized: ${resolved.pythonNormalizedVersion}`);
  console.log(`runtime/sdk pin: ${resolved.runtimeVersion}`);
  if (appliedPaths.length > 0) {
    console.log('updated:');
    for (const path of appliedPaths) console.log(`  ${path}`);
  }
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const resolved = resolveReleaseVersions({
    channel: args.channel || process.env.RELEASE_CHANNEL || process.env.CHANNEL || process.env.ELECTRON_UPDATE_CHANNEL || 'stable',
    releaseDate: args.releaseDate || process.env.RELEASE_DATE || null,
    hotfix: args.hotfix,
  });
  const appliedPaths = args.apply ? applyReleaseVersions(resolved) : [];
  if (args.json) {
    console.log(JSON.stringify({ ...resolved, appliedPaths }, null, 2));
  } else if (args.env) {
    console.log(formatEnv(resolved));
  } else {
    printSummary(resolved, appliedPaths);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch (error) {
    console.error(`[release-versions] ERROR: ${error.message || error}`);
    process.exit(1);
  }
}

export {
  UPDATE_METADATA_FILE_PATTERN,
  applyReleaseVersions,
  artifactStorageChannel,
  dateVersion,
  formatEnv,
  isPrereleaseVersion,
  isScheduledReleaseDate,
  isoReleaseDate,
  normalizeReleaseChannel,
  normalizeBetaNumber,
  nextBetaNumber,
  nextScheduledReleaseDate,
  parseArgs,
  parseReleaseVersion,
  resolveReleaseVersions,
  toPep440Version,
  usesPrereleaseVersions,
  vscodeExtensionMetadataForChannel,
  vscodeVsixFilename,
};
