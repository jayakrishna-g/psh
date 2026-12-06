#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  build,
  buildDesktopJs,
  packageDesktopNative,
  buildRuntimeBindings,
  checkReleaseEnv,
  checkVersions,
  prepareBootstrapAssets,
  redact,
  releaseEnv,
  releaseEnvSummary,
  requireCommand,
  resolveDesktopPlatforms,
  run,
  selectDesktopPublishFiles,
  selectWheel,
  verify,
} from './release.mjs';
import {
  applyReleaseVersions,
  formatEnv,
  isPrereleaseVersion,
  normalizeReleaseChannel,
  parseReleaseVersion,
  resolveReleaseVersions,
  vscodeExtensionMetadataForChannel,
} from './resolve-release-versions.mjs';
import {
  runVerifyRuntimeWheels,
} from './runtime-wheels.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// The release workspaces live at the repository root.
const REPO_ROOT = ROOT;

const COMMANDS = new Set([
  'version',
  'generate',
  'sanity',
  'build',
  // Internal: package the desktop app for an explicit platform set without the
  // full-build clean. Used by the Docker cross-build (`buildDesktopInDocker`)
  // re-invoking this CLI inside the electron-builder Wine container.
  'build-desktop',
  'verify',
  'verify-runtime-wheels',
  // Release-cycle helpers (Part 5d of the release-tooling fix plan).
  'status',
  'clean-generated',
  'tag',
  'notes',
  // Pre-publish channel-isolation preflight: runs every check that has to
  // hold before a beta push so an in-the-wild stable user (e.g. 0.1.20)
  // cannot pick up the beta. Exit non-zero on any violation.
  'isolation-check',
  'help',
]);

function usage() {
  return `
Usage:
  node scripts/release-cli.mjs <command> [options]

Core commands:
  version              Resolve/apply channel versions
  generate             Generate release files (variant manifests, bootstrap assets)
  sanity               Run pre-release sanity checks
  build                Resolve version, sanity-check, generate, then build artifacts
  verify               Verify built artifacts
  verify-runtime-wheels
                       Resolve cairnly-local-runtime and all pinned runtime
                       constraints with uv pip compile against the configured
                       PyPI index. Optional positional args limit targets.

Release-cycle helpers:
  status               Dry-run summary of the next release + working-tree health
  clean-generated      Remove gitignored variant.json siblings + .generated/
  tag                  Create v<VERSION> git tag (use --push to push to remote)
  notes                Generate Markdown release notes since the last release tag
  isolation-check      Prove the staged build cannot affect the OTHER channel's
                       users before you distribute it.

Common options:
  --channel stable|beta
  --only name[,name]
  --except name[,name]
  --platforms mac,win,linux   Desktop target platforms (default: host).
                              win/linux build in the electron-builder Wine
                              Docker image; mac builds natively. Pair with
                              CAIRNLY_MAC_ARCH / CAIRNLY_WIN_ARCH / CAIRNLY_LINUX_ARCH.
  --release-date YYYY-MM-DD
  --hotfix
  --apply / --no-apply-version

Tag options:
  --push                Push the new tag to the remote (default: no)
  --remote NAME         Remote to push to (default: origin)
  --force               Replace an existing tag at HEAD
  --allow-dirty         Tag even with uncommitted changes

Notes options:
  --since GIT-REF       Walk commits since this ref (default: latest v* tag)
  --out PATH            Write to a file (default: stdout)

Runtime wheel options:
  --allow-public-downloads
                        Allow PyPI fallback while verifying dependency
                        resolution
  --extra-index-url URL Override fallback URL used with
                        --allow-public-downloads
`;
}

function takeValue(argv, index, flag) {
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value`);
  return value;
}

function parseCliArgs(argv) {
  if (argv[0] && !argv[0].startsWith('-') && !COMMANDS.has(argv[0])) {
    throw new Error(`Unknown command: ${argv[0]}`);
  }
  const args = {
    command: COMMANDS.has(argv[0]) ? argv[0] : 'help',
    channel: null,
    only: null,
    except: null,
    platforms: null,
    stage: null,
    releaseDate: null,
    hotfix: false,
    json: false,
    env: false,
    apply: null,
    file: null,
    name: null,
    // Release-cycle helper flags (Part 5d).
    push: false,
    remote: null,
    force: false,
    allowDirty: false,
    since: null,
    out: null,
    dryRun: false,
    allowPublicDownloads: false,
    extraIndexUrl: null,
    positional: [],
  };
  const start = COMMANDS.has(argv[0]) ? 1 : 0;
  for (let index = start; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--channel') args.channel = takeValue(argv, index++, value);
    else if (value.startsWith('--channel=')) args.channel = value.slice('--channel='.length);
    else if (value === '--only') args.only = takeValue(argv, index++, value);
    else if (value.startsWith('--only=')) args.only = value.slice('--only='.length);
    else if (value === '--except') args.except = takeValue(argv, index++, value);
    else if (value.startsWith('--except=')) args.except = value.slice('--except='.length);
    else if (value === '--platforms') args.platforms = takeValue(argv, index++, value);
    else if (value.startsWith('--platforms=')) args.platforms = value.slice('--platforms='.length);
    else if (value === '--stage') args.stage = takeValue(argv, index++, value);
    else if (value.startsWith('--stage=')) args.stage = value.slice('--stage='.length);
    else if (value === '--release-date' || value === '--date') args.releaseDate = takeValue(argv, index++, value);
    else if (value.startsWith('--release-date=')) args.releaseDate = value.slice('--release-date='.length);
    else if (value.startsWith('--date=')) args.releaseDate = value.slice('--date='.length);
    else if (value === '--hotfix') args.hotfix = true;
    else if (value === '--json') args.json = true;
    else if (value === '--env') args.env = true;
    else if (value === '--apply' || value === '--apply-version') args.apply = true;
    else if (value === '--no-apply-version') args.apply = false;
    else if (value === '--file') args.file = takeValue(argv, index++, value);
    else if (value.startsWith('--file=')) args.file = value.slice('--file='.length);
    else if (value === '--push') args.push = true;
    else if (value === '--no-push') args.push = false;
    else if (value === '--remote') args.remote = takeValue(argv, index++, value);
    else if (value.startsWith('--remote=')) args.remote = value.slice('--remote='.length);
    else if (value === '--force') args.force = true;
    else if (value === '--allow-dirty') args.allowDirty = true;
    else if (value === '--since') args.since = takeValue(argv, index++, value);
    else if (value.startsWith('--since=')) args.since = value.slice('--since='.length);
    else if (value === '--out') args.out = takeValue(argv, index++, value);
    else if (value.startsWith('--out=')) args.out = value.slice('--out='.length);
    else if (value === '--dry-run') args.dryRun = true;
    else if (value === '--allow-public-downloads') args.allowPublicDownloads = true;
    else if (value === '--extra-index-url') args.extraIndexUrl = takeValue(argv, index++, value);
    else if (value.startsWith('--extra-index-url=')) args.extraIndexUrl = value.slice('--extra-index-url='.length);
    else if (value === '-h' || value === '--help') args.command = 'help';
    else if (value.startsWith('--')) throw new Error(`Unknown option: ${value}`);
    else args.positional.push(value);
  }
  return args;
}

function resolveVersionsFromArgs(args) {
  return resolveReleaseVersions({
    channel: args.channel || process.env.RELEASE_CHANNEL || process.env.CHANNEL || process.env.ELECTRON_UPDATE_CHANNEL || 'stable',
    releaseDate: args.releaseDate || process.env.RELEASE_DATE || null,
    hotfix: args.hotfix,
  });
}

function printResolved(resolved, appliedPaths = [], args = {}) {
  if (args.json) {
    console.log(JSON.stringify({ ...resolved, appliedPaths }, null, 2));
  } else if (args.env) {
    console.log(formatEnv(resolved));
  } else {
    console.log(`[release] channel=${resolved.releaseChannel} electron=${resolved.electronUpdateChannel} npmTag=${resolved.npmDistTag}`);
    console.log(`[release] version=${resolved.version} python=${resolved.pythonNormalizedVersion} target=${resolved.targetReleaseDate}`);
    if (appliedPaths.length > 0) {
      for (const path of appliedPaths) console.log(`[release] updated ${path}`);
    }
  }
}

function applyVersionIfNeeded(args, defaultApply = false) {
  const shouldApply = args.apply ?? defaultApply;
  const resolved = resolveVersionsFromArgs(args);
  const appliedPaths = shouldApply ? applyReleaseVersions(resolved) : [];
  printResolved(resolved, appliedPaths, args);
  return resolved;
}

async function sanity(env, options = {}) {
  await Promise.all([requireCommand('node'), requireCommand('pnpm'), requireCommand('uv')]);
  checkVersions(env);
  checkReleaseEnv(env);
  await run('git', ['diff', '--check'], {
    cwd: REPO_ROOT,
    env,
    label: 'git diff --check',
  });
  if (options.log !== false) {
    console.log('[release] sanity ok');
    for (const entry of releaseEnvSummary(env)) {
      console.log(`[release]   ${entry.key}=${entry.value} (${entry.source})`);
    }
  }
}

function generatedFileSummary() {
  return [
    'apps/cli/variant.json',
    'packages/runtime-bindings/variant.json',
    'apps/vscode-extension/variant.json',
    'apps/runtime/local_runtime/variant.json',
    '.generated/runtime-bootstrap/runtime-constraints-minimal.txt',
    '.generated/runtime-bootstrap/runtime-constraints-lazy-document-tools.txt',
    '.generated/runtime-bootstrap/runtime-constraints.txt',
  ];
}

// ---------------------------------------------------------------------------
// Release-cycle helpers (Part 5d)
// ---------------------------------------------------------------------------

/** Paths the `clean-generated` command nukes. Centralized so the Makefile
 *  target, status warnings, and the test all share one list. */
function generatedPaths() {
  return [
    join(ROOT, '.generated'),
    join(ROOT, 'apps', 'cli', 'variant.json'),
    join(ROOT, 'apps', 'cli', 'scripts', 'runtime-bootstrap'),
    join(ROOT, 'packages', 'runtime-bindings', 'variant.json'),
    join(ROOT, 'apps', 'vscode-extension', 'variant.json'),
    join(ROOT, 'apps', 'vscode-extension', 'scripts', 'runtime-bootstrap'),
    join(ROOT, 'apps', 'runtime', 'local_runtime', 'variant.json'),
  ];
}

export function cleanGenerated({ dryRun = false } = {}) {
  const removed = [];
  for (const path of generatedPaths()) {
    if (!existsSync(path)) continue;
    if (!dryRun) {
      rmSync(path, { recursive: true, force: true });
    }
    removed.push(path);
  }
  return removed;
}

function runCleanGenerated(args) {
  const removed = cleanGenerated({ dryRun: args.dryRun });
  if (args.json) {
    console.log(JSON.stringify({ removed, dryRun: args.dryRun }, null, 2));
    return;
  }
  if (removed.length === 0) {
    console.log('[release] clean-generated: nothing to remove');
    return;
  }
  const label = args.dryRun ? 'would remove' : 'removed';
  for (const path of removed) console.log(`[release] ${label} ${path}`);
}

/**
 * Inspect a bundled `variant.json` (if it exists) to infer which channel
 * the working tree was last generated for. Returns `null` when no such
 * files exist.
 */
function inferWorkingTreeChannel() {
  for (const path of [
    join(ROOT, 'apps', 'cli', 'variant.json'),
    join(ROOT, 'packages', 'runtime-bindings', 'variant.json'),
    join(ROOT, 'apps', 'vscode-extension', 'variant.json'),
    join(ROOT, 'apps', 'runtime', 'local_runtime', 'variant.json'),
  ]) {
    if (!existsSync(path)) continue;
    try {
      const manifest = JSON.parse(readFileSync(path, 'utf8'));
      if (manifest && typeof manifest.variant === 'string') {
        return { variant: manifest.variant, sourcePath: path };
      }
    } catch {
      // Try the next sibling.
    }
  }
  return null;
}

function currentVersionFromFile() {
  try {
    return readFileSync(join(ROOT, 'VERSION'), 'utf8').trim();
  } catch {
    return null;
  }
}

/**
 * Pre-release "is the tree sane?" report. No mutation. Resolves what the
 * next release would look like for the requested channel, prints the
 * current VERSION + working-tree channel + any stale generated files.
 */
export function releaseStatus(args) {
  const requestedChannel = normalizeReleaseChannel(
    args.channel || process.env.RELEASE_CHANNEL || process.env.CHANNEL || process.env.ELECTRON_UPDATE_CHANNEL || 'stable',
  );
  const currentVersion = currentVersionFromFile();
  let currentParsed = null;
  try {
    if (currentVersion) currentParsed = parseReleaseVersion(currentVersion);
  } catch {
    // Legacy non-release version; leave parsed null.
  }
  const inferred = inferWorkingTreeChannel();
  const stale = generatedPaths().filter(existsSync);

  let nextResolved = null;
  let nextError = null;
  try {
    nextResolved = resolveReleaseVersions({
      channel: requestedChannel.releaseChannel,
      releaseDate: args.releaseDate || process.env.RELEASE_DATE || null,
      hotfix: args.hotfix,
    });
  } catch (error) {
    nextError = error instanceof Error ? error.message : String(error);
  }

  const payload = {
    requestedChannel: requestedChannel.releaseChannel,
    electronUpdateChannel: requestedChannel.electronUpdateChannel,
    currentVersion,
    currentVersionKind: currentParsed?.prerelease ? 'beta' : currentParsed ? 'stable' : 'unknown',
    workingTreeChannel: inferred?.variant ?? null,
    workingTreeChannelSource: inferred?.sourcePath ?? null,
    staleGeneratedFiles: stale,
    next: nextResolved
      ? {
          version: nextResolved.version,
          pythonVersion: nextResolved.pythonNormalizedVersion,
          targetReleaseDate: nextResolved.targetReleaseDate,
          scheduledRelease: nextResolved.scheduledRelease,
          hotfix: nextResolved.hotfix,
          cliPackageName: nextResolved.cliPackageName,
          cliBinaryName: nextResolved.cliBinaryName,
        }
      : null,
    nextError,
  };

  if (args.json) {
    console.log(JSON.stringify(payload, null, 2));
    return payload;
  }

  console.log(`channel:           ${payload.requestedChannel} (electron: ${payload.electronUpdateChannel})`);
  console.log(`current VERSION:   ${payload.currentVersion ?? '(missing)'} (${payload.currentVersionKind})`);
  if (payload.workingTreeChannel) {
    console.log(`working-tree:      generated for "${payload.workingTreeChannel}" (${payload.workingTreeChannelSource})`);
  } else {
    console.log('working-tree:      no generated variant files (clean)');
  }
  // Treat prod/stable/latest as synonyms when comparing the working-tree's
  // generated variant against the requested channel. variant.json uses
  // `variant: prod` for what the release CLI calls `stable`.
  const treeChannelAlias = payload.workingTreeChannel === 'prod' ? 'stable' : payload.workingTreeChannel;
  if (treeChannelAlias && treeChannelAlias !== payload.requestedChannel) {
    console.log(`WARNING: working tree was generated for "${payload.workingTreeChannel}" but you asked about "${payload.requestedChannel}".`);
    console.log('         Run `make clean-generated` (or `release-cli clean-generated`) before cutting.');
  }
  if (payload.staleGeneratedFiles.length > 0) {
    console.log('stale generated files (run `make clean-generated` to remove):');
    for (const path of payload.staleGeneratedFiles) console.log(`  ${path}`);
  }
  if (payload.next) {
    const { version, pythonVersion, targetReleaseDate, scheduledRelease, hotfix } = payload.next;
    console.log(`next release:      ${version} (python ${pythonVersion})`);
    console.log(`target date:       ${targetReleaseDate}${scheduledRelease ? '' : ' (off-schedule)'}${hotfix ? ' [hotfix]' : ''}`);
    console.log(`cli package/bin:   ${payload.next.cliPackageName} -> ${payload.next.cliBinaryName}`);
  } else if (nextError) {
    console.log(`next release:      cannot resolve (${nextError})`);
  }
  return payload;
}

function spawnGit(args, options = {}) {
  const result = spawnSync('git', args, {
    cwd: options.cwd || REPO_ROOT,
    encoding: 'utf8',
    stdio: options.stdio || ['ignore', 'pipe', 'pipe'],
  });
  if (options.allowFailure) return result;
  if (result.status !== 0) {
    const stderr = result.stderr ? result.stderr.trim() : '';
    throw new Error(`git ${args.join(' ')} failed (${result.status}): ${stderr}`);
  }
  return result;
}

function workingTreeIsClean() {
  const result = spawnGit(['status', '--porcelain'], { allowFailure: true });
  if (result.status !== 0) return false;
  return (result.stdout || '').trim() === '';
}

function tagExists(tag) {
  const result = spawnGit(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], { allowFailure: true });
  return result.status === 0;
}

/**
 * Create (and optionally push) the `v<VERSION>` git tag for whatever
 * VERSION the working tree currently has applied. Refuses dirty trees
 * unless `--allow-dirty` and existing tags unless `--force`.
 */
export function gitTag(args) {
  const version = currentVersionFromFile();
  if (!version) throw new Error('Cannot tag: VERSION file is missing or empty');
  const tag = `v${version}`;
  if (!args.allowDirty && !workingTreeIsClean()) {
    throw new Error('Working tree is dirty. Commit / stash, or pass --allow-dirty.');
  }
  if (tagExists(tag) && !args.force) {
    throw new Error(`Tag ${tag} already exists. Pass --force to replace it.`);
  }
  const tagArgs = ['tag', '-a'];
  if (args.force) tagArgs.push('-f');
  tagArgs.push(tag, '-m', tag);
  spawnGit(tagArgs, { stdio: 'inherit' });
  console.log(`[release] tagged ${tag}`);
  if (args.push) {
    const remote = args.remote || 'origin';
    const pushArgs = ['push', remote, tag];
    if (args.force) pushArgs.push('--force');
    spawnGit(pushArgs, { stdio: 'inherit' });
    console.log(`[release] pushed ${tag} to ${remote}`);
  } else {
    console.log(`[release] tag created locally. Run with --push to push to origin.`);
  }
  return tag;
}

const CONVENTIONAL_GROUPS = [
  { key: 'feat', heading: 'Features' },
  { key: 'fix', heading: 'Fixes' },
  { key: 'perf', heading: 'Performance' },
  { key: 'refactor', heading: 'Refactors' },
  { key: 'docs', heading: 'Docs' },
  { key: 'test', heading: 'Tests' },
  { key: 'build', heading: 'Build' },
  { key: 'chore', heading: 'Chores' },
];
const CONVENTIONAL_KEYS = new Set(CONVENTIONAL_GROUPS.map((entry) => entry.key));

function previousTagBefore(version) {
  // Most recent `v*` tag, excluding the current v<VERSION> if it exists.
  const result = spawnGit(['tag', '--list', 'v*', '--sort=-version:refname'], { allowFailure: true });
  if (result.status !== 0) return null;
  const tags = (result.stdout || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (const tag of tags) {
    if (version && tag === `v${version}`) continue;
    return tag;
  }
  return null;
}

function groupCommits(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const subject = (entry.subject || '').trim();
    const match = subject.match(/^([a-z]+)(?:\([^)]+\))?!?:\s*(.*)$/i);
    let key = 'other';
    let heading = 'Other';
    let title = subject;
    if (match) {
      const candidate = match[1].toLowerCase();
      if (CONVENTIONAL_KEYS.has(candidate)) {
        key = candidate;
        heading = CONVENTIONAL_GROUPS.find((group) => group.key === candidate).heading;
        title = match[2] || subject;
      }
    }
    if (!groups.has(key)) groups.set(key, { heading, entries: [] });
    groups.get(key).entries.push({ ...entry, title });
  }
  return groups;
}

/**
 * Walk `git log <since>..HEAD --no-merges` and emit a Markdown changelog
 * grouped by conventional-commit prefix.
 */
export function releaseNotes(args) {
  const version = currentVersionFromFile();
  const since = args.since || previousTagBefore(version);
  const range = since ? `${since}..HEAD` : 'HEAD';
  const result = spawnGit([
    'log',
    range,
    '--no-merges',
    "--pretty=format:%H%x09%an%x09%s",
  ], { allowFailure: true });
  if (result.status !== 0) {
    throw new Error(`git log ${range} failed: ${(result.stderr || '').trim()}`);
  }
  const entries = (result.stdout || '')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, author, ...rest] = line.split('\t');
      return { sha, author, subject: rest.join('\t') };
    });
  const groups = groupCommits(entries);
  const lines = [];
  lines.push(`# v${version ?? '(unreleased)'}`);
  if (since) lines.push(`\n_Changes since \`${since}\`._`);
  for (const group of [...CONVENTIONAL_GROUPS, { key: 'other', heading: 'Other' }]) {
    const bucket = groups.get(group.key);
    if (!bucket || bucket.entries.length === 0) continue;
    lines.push(`\n## ${bucket.heading}`);
    for (const entry of bucket.entries) {
      lines.push(`- ${entry.title} (${entry.sha.slice(0, 8)})`);
    }
  }
  const markdown = `${lines.join('\n')}\n`;
  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, markdown);
    console.error(`[release] wrote ${args.out}`);
  } else {
    process.stdout.write(markdown);
  }
  return markdown;
}

// ---------------------------------------------------------------------------
// isolation-check
//
// Prove that the currently-staged build, if published, cannot affect users
// on the OTHER channel. Specifically protects against the scenario:
// "we ship beta 26.515.0-beta.1 and a 0.1.20 stable user picks it up."
//
// Walks every channel a leak could travel through and either confirms
// closed, or surfaces the offending fact. Exits non-zero on any
// violation; safe to run as a CI gate before any push.
// ---------------------------------------------------------------------------

/**
 * Run the isolation preflight against the supplied env. Returns a list
 * of issues (strings). An empty list means safe to publish.
 *
 * Pure read-only. Touches the filesystem (artifacts/, desktop/release/,
 * variant manifests, runtime-constraints.txt, package.json) but never
 * writes or makes network calls. Tests pass `options.artifactsDir` and
 * `options.releaseDir` to point at fixtures.
 */
export function isolationCheck(env, options = {}) {
  const issues = [];
  const channel = normalizeReleaseChannel(env.ELECTRON_UPDATE_CHANNEL || env.RELEASE_CHANNEL || env.CHANNEL || 'stable');
  const identityChannel = channel.releaseChannel;
  const version = env.VERSION;
  const targets = options.targets ? new Set(options.targets) : null;
  const checksTarget = (name) => !targets || targets.has(name);
  if (!version) {
    return ['isolation-check requires env.VERSION to be set (run via release-cli, or set it explicitly)'];
  }

  // 1. Version + channel must agree. A beta channel publishing a stable
  //    version (or vice versa) is the root of every other contamination.
  //    Nightly publishes beta-line prerelease versions, so it shares the
  //    beta prerelease rule.
  const versionIsPrerelease = isPrereleaseVersion(version);
  if (channel.releaseChannel !== 'stable' && !versionIsPrerelease) {
    issues.push(`channel=${channel.releaseChannel} but VERSION=${version} is not a PEP-440 prerelease`);
  }
  if (channel.releaseChannel === 'stable' && versionIsPrerelease) {
    issues.push(`channel=stable but VERSION=${version} is a prerelease`);
  }

  // 2. Desktop artifacts — the load-bearing check. selectDesktopPublishFiles
  //    fail-closes on stale binaries, opposite-channel YAML, missing
  //    metadata, and orphan blockmaps. Surface its error as one issue
  //    rather than letting it throw, so isolation-check returns all
  //    violations at once.
  if (checksTarget('desktop')) {
    try {
      selectDesktopPublishFiles(channel.electronUpdateChannel, version, {
        releaseDir: options.releaseDir,
      });
    } catch (error) {
      issues.push(`desktop release directory: ${error instanceof Error ? error.message.split('. ')[0] : String(error)}`);
    }
  }

  // 3. Wheel artifacts — must be the current PEP-440 version and nothing
  //    else. Catches a stale beta wheel sitting next to a stable build.
  for (const name of ['runtime', 'sdk'].filter(checksTarget)) {
    try {
      selectWheel(name, version, { artifactsDir: options.artifactsDir });
    } catch (error) {
      issues.push(`${name} wheel: ${error instanceof Error ? error.message.split('. ')[0] : String(error)}`);
    }
  }

  // 4. CLI package name must follow the channel. Stable publishes as
  //    `cairnly-cli` (binary `cairnly`); beta publishes as `cairnly-cli-beta`
  //    (binary `cairnly-beta`); nightly publishes as `cairnly-cli-nightly`
  //    (binary `cairnly-nightly`). A channel mismatch means an `npm publish`
  //    on beta could end up overwriting `cairnly-cli@latest`.
  if (checksTarget('cli')) {
    const cliPackagePath = options.cliPackagePath || join(ROOT, 'apps', 'cli', 'package.json');
    if (!existsSync(cliPackagePath)) {
      issues.push(`cli/package.json is missing at ${cliPackagePath}`);
    } else {
      const cliPkg = JSON.parse(readFileSync(cliPackagePath, 'utf8'));
      const expectedName = identityChannel === 'nightly' ? 'cairnly-cli-nightly'
        : identityChannel === 'beta' ? 'cairnly-cli-beta' : 'cairnly-cli';
      if (cliPkg.name !== expectedName) {
        issues.push(`cli/package.json name=${cliPkg.name} but channel=${identityChannel} expects ${expectedName}`);
      }
      if (cliPkg.version !== version) {
        issues.push(`cli/package.json version=${cliPkg.version} but env.VERSION=${version}`);
      }
    }
  }

  // 4a. Runtime bindings is an independently-published npm package, so it
  //     must move in lockstep with the rest of the release train.
  if (checksTarget('runtime-bindings')) {
    const runtimeBindingsPackagePath = options.runtimeBindingsPackagePath || join(ROOT, 'packages', 'runtime-bindings', 'package.json');
    if (!existsSync(runtimeBindingsPackagePath)) {
      issues.push(`runtime-bindings/package.json is missing at ${runtimeBindingsPackagePath}`);
    } else {
      const runtimeBindingsPkg = JSON.parse(readFileSync(runtimeBindingsPackagePath, 'utf8'));
      if (runtimeBindingsPkg.name !== 'cairnly-runtime-bindings') {
        issues.push(`runtime-bindings/package.json name=${runtimeBindingsPkg.name} but expected cairnly-runtime-bindings`);
      }
      if (runtimeBindingsPkg.version !== version) {
        issues.push(`runtime-bindings/package.json version=${runtimeBindingsPkg.version} but env.VERSION=${version}`);
      }
    }
  }

  // 4b. VS Code extension identity must follow the channel. Stable and beta
  //     install into VS Code side-by-side only if the extension package id,
  //     contributed view id, and command ids do not collide.
  if (checksTarget('vscode')) {
    const vscodePackagePath = options.vscodePackagePath || join(ROOT, 'apps', 'vscode-extension', 'package.json');
    if (!existsSync(vscodePackagePath)) {
      issues.push(`vscode-extension/package.json is missing at ${vscodePackagePath}`);
    } else {
      const vscodePkg = JSON.parse(readFileSync(vscodePackagePath, 'utf8'));
      const expected = vscodeExtensionMetadataForChannel(channel.releaseChannel);
      const expectedCommands = Object.values(expected.commands).map((entry) => entry.command);
      const actualCommands = Array.isArray(vscodePkg.contributes?.commands)
        ? vscodePkg.contributes.commands.map((entry) => entry?.command).filter(Boolean)
        : [];
      const actualViewContainers = vscodePkg.contributes?.viewsContainers?.activitybar;
      const actualViews = vscodePkg.contributes?.views?.[expected.activityBarId];
      if (vscodePkg.name !== expected.packageName) {
        issues.push(`vscode-extension/package.json name=${vscodePkg.name} but channel=${channel.releaseChannel} expects ${expected.packageName}`);
      }
      if (vscodePkg.version !== version) {
        issues.push(`vscode-extension/package.json version=${vscodePkg.version} but env.VERSION=${version}`);
      }
      if (!Array.isArray(actualViewContainers) || actualViewContainers[0]?.id !== expected.activityBarId) {
        issues.push(`vscode-extension activitybar id does not match channel=${channel.releaseChannel} (${expected.activityBarId})`);
      }
      if (!Array.isArray(actualViews) || actualViews[0]?.id !== expected.sidebarViewId) {
        issues.push(`vscode-extension sidebar view id does not match channel=${channel.releaseChannel} (${expected.sidebarViewId})`);
      }
      for (const command of expectedCommands) {
        if (!actualCommands.includes(command)) {
          issues.push(`vscode-extension command ${command} is missing for channel=${channel.releaseChannel}`);
        }
      }
    }
  }

  // 5. runtime-constraints.txt must not install cairnly-sdk directly. The SDK is
  //    vendored into cairnly-local-runtime via Hatchling force-include, and PyApp
  //    embeds that runtime wheel. Constraints should only carry third-party
  //    runtime dependencies, with no local editable/project entries.
  const explicitConstraintsPath = options.runtimeBindingsConstraintsPath || options.constraintsPath;
  const runtimeBootstrapDir = join(ROOT, 'packages', 'runtime-bindings', 'scripts', 'runtime-bootstrap');
  const runtimeConstraintFiles = [
    'runtime-constraints-minimal.txt',
    'runtime-constraints-lazy-document-tools.txt',
    'runtime-constraints.txt',
  ];
  const constraintChecks = explicitConstraintsPath
    ? [{
        applies: checksTarget('runtime-bindings') || checksTarget('desktop'),
        path: explicitConstraintsPath,
        label: 'runtime-bindings runtime-constraints.txt',
      }]
    : runtimeConstraintFiles.map((fileName) => ({
        applies: checksTarget('runtime-bindings') || checksTarget('desktop'),
        path: join(runtimeBootstrapDir, fileName),
        label: `runtime-bindings ${fileName}`,
      }));
  for (const constraintCheck of constraintChecks) {
    if (!constraintCheck.applies) continue;
    const constraintsPath = constraintCheck.path;
    if (!existsSync(constraintsPath)) {
      issues.push(`${constraintCheck.label} is missing at ${constraintsPath}`);
    } else {
      const constraints = readFileSync(constraintsPath, 'utf8');
      const requirementLines = constraints
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith('#'))
        .join('\n');
      if (/^cairnly-sdk==/m.test(requirementLines)) {
        issues.push(`${constraintCheck.label} must not include cairnly-sdk because SDK is vendored into cairnly-local-runtime`);
      }
      if (/^-e\s/m.test(requirementLines) || /^\.$/m.test(requirementLines) || /\.\.\//.test(requirementLines)) {
        issues.push(`${constraintCheck.label} must not include local editable/path entries`);
      }
    }
  }

  // 6. Variant manifest siblings (the ones copied into per-package dirs by
  //    `release-cli generate`) must agree on the channel.
  const variantSiblings = options.variantSiblings || [
    { target: 'cli', path: join(ROOT, 'apps', 'cli', 'variant.json') },
    { target: 'runtime-bindings', path: join(ROOT, 'packages', 'runtime-bindings', 'variant.json') },
    { target: 'vscode', path: join(ROOT, 'apps', 'vscode-extension', 'variant.json') },
    { target: 'runtime', path: join(ROOT, 'apps', 'runtime', 'local_runtime', 'variant.json') },
  ];
  const expectedVariant = identityChannel === 'nightly' ? 'nightly'
    : identityChannel === 'beta' ? 'beta' : 'prod';
  for (const entry of variantSiblings) {
    const path = typeof entry === 'string' ? entry : entry.path;
    const target = typeof entry === 'string' ? null : entry.target;
    if (target && !checksTarget(target)) continue;
    if (!existsSync(path)) {
      issues.push(`${path} is missing`);
      continue;
    }
    try {
      const manifest = JSON.parse(readFileSync(path, 'utf8'));
      if (manifest && typeof manifest.variant === 'string' && manifest.variant !== expectedVariant) {
        issues.push(`${path} variant=${manifest.variant} but channel=${channel.releaseChannel} expects ${expectedVariant}`);
      }
    } catch (error) {
      issues.push(`${path}: failed to parse (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  return issues;
}

function runIsolationCheck(env, args, options = {}) {
  const issues = isolationCheck(env, options.checkOptions || {});
  const channel = normalizeReleaseChannel(env.ELECTRON_UPDATE_CHANNEL || env.RELEASE_CHANNEL || env.CHANNEL || 'stable');
  if (args.json) {
    console.log(JSON.stringify({
      channel: channel.releaseChannel,
      version: env.VERSION,
      ok: issues.length === 0,
      issues,
    }, null, 2));
  } else if (issues.length === 0) {
    console.log(`[isolation-check] OK channel=${channel.releaseChannel} version=${env.VERSION}`);
    console.log(`[isolation-check]   no channel contamination — safe to publish`);
  } else {
    console.log(`[isolation-check] FAIL channel=${channel.releaseChannel} version=${env.VERSION}`);
    for (const issue of issues) console.log(`[isolation-check]   ! ${issue}`);
    console.log(`[isolation-check] DO NOT PUBLISH. Run \`make clean-generated && release-cli build --channel=${channel.releaseChannel}\` and re-check.`);
  }
  if (issues.length > 0 && options.throwOnFailure) {
    throw new Error(`Release isolation check failed for channel=${channel.releaseChannel} version=${env.VERSION}. DO NOT PUBLISH.`);
  }
  if (issues.length > 0) process.exitCode = 1;
  return { channel: channel.releaseChannel, version: env.VERSION, issues };
}

const RELEASE_UNITS = ['runtime-bindings', 'cli', 'runtime', 'sdk', 'vscode', 'desktop'];

function selectsUnit(list, name) {
  return String(list).split(',').map((part) => part.trim()).includes(name);
}

function scopedReleaseTargets(args) {
  const targets = RELEASE_UNITS.filter((name) => (
    (!args.only || selectsUnit(args.only, name)) && (!args.except || !selectsUnit(args.except, name))
  ));
  if ((args.only || args.except) && targets.length === 0) {
    throw new Error(`Unknown release target: ${args.only || args.except}`);
  }
  return targets;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);
  if (args.command === 'help') {
    console.log(usage().trim());
    return;
  }

  if (args.command === 'version') {
    applyVersionIfNeeded(args, args.apply === true);
    return;
  }

  // Cycle helpers that do not need releaseEnv() setup.
  if (args.command === 'clean-generated') {
    runCleanGenerated(args);
    return;
  }
  if (args.command === 'status') {
    releaseStatus(args);
    return;
  }
  if (args.command === 'tag') {
    gitTag(args);
    return;
  }
  if (args.command === 'notes') {
    releaseNotes(args);
    return;
  }

  // isolation-check needs a real channel-scoped env so it can pick the
  // right variant/cli/wheel patterns.
  if (args.command === 'isolation-check') {
    const env = releaseEnv(args.channel);
    const targets = scopedReleaseTargets(args);
    runIsolationCheck(env, args, { checkOptions: { targets } });
    return;
  }

  if (args.command === 'build') {
    applyVersionIfNeeded(args, args.apply !== false);
  }

  const env = releaseEnv(args.channel);
  if (args.platforms !== null) env.CAIRNLY_DESKTOP_PLATFORMS = args.platforms;
  console.log(`[release] version=${env.VERSION} channel=${env.RELEASE_CHANNEL} electronUpdateChannel=${env.ELECTRON_UPDATE_CHANNEL} variant=${env.CAIRNLY_VARIANT}`);

  if (args.command === 'sanity') {
    await sanity(env);
  } else if (args.command === 'generate') {
    prepareBootstrapAssets(env);
    for (const file of generatedFileSummary()) console.log(`[release] generated ${file}`);
  } else if (args.command === 'build') {
    await sanity(env);
    prepareBootstrapAssets(env);
    await build(env, args.only, args.except);
  } else if (args.command === 'build-desktop') {
    // Container entrypoint: package the desktop app for the requested platforms
    // without the full-build clean (host `build()` already cleaned + accumulates
    // artifacts in desktop/release/). Versions are already applied in the
    // mounted tree, so no sanity/version pass here. Build workspace packages
    // that Desktop imports directly; the `--only=desktop` path skips the
    // standalone package tasks that the full release runs, so a fresh container
    // has no dist outputs for these imports.
    // --stage=js stops after the bundle in desktop/out, --stage=package starts
    // from it: CI builds the bundle while the runtime launchers build, and
    // packages once both are done. No --stage runs both, as before.
    const stage = args.stage || 'all';
    if (!['all', 'js', 'package'].includes(stage)) {
      throw new Error(`Unknown --stage ${stage}; expected js or package.`);
    }
    if (stage !== 'package') {
      prepareBootstrapAssets(env);
      await buildRuntimeBindings(env);
      await buildDesktopJs(env);
    }
    if (stage === 'package') {
      const missing = [
        join(ROOT, 'apps', 'desktop', 'out'),
        join(ROOT, 'packages', 'runtime-bindings', 'dist'),
      ].filter((path) => !existsSync(path));
      if (missing.length > 0) {
        throw new Error(`--stage=package packages an existing bundle; run --stage=js first (missing ${missing.join(', ')}).`);
      }
    }
    if (stage !== 'js') await packageDesktopNative(env, resolveDesktopPlatforms(env));
  } else if (args.command === 'verify') {
    await verify(env, args.only, args.except);
  } else if (args.command === 'verify-runtime-wheels') {
    runVerifyRuntimeWheels(env, args);
  } else {
    throw new Error(`Unknown command: ${args.command}`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(`[release] ERROR: ${redact(error.stack || error.message || error)}`);
    process.exit(1);
  });
}

export {
  parseCliArgs,
  sanity,
};
