'use strict';

const fs = require('node:fs');
const path = require('node:path');

// The variant names cairnly-doctor.ps1 accepts via -Variant, minus 'all': a launcher
// always targets the variant its own package was built for.
const VARIANTS = ['prod', 'beta', 'nightly', 'dev'];

// The double-clickable entry points, and the scenario each one runs. These are
// exactly the entries the app's Help menu offers, so launch.ts is checked
// against this list; a folder-only entry belongs in LAUNCHER_DIR_FILES below
// instead, never here.
const LAUNCHERS = [
  { file: 'cairnly_doctor_diagnose.cmd', scenario: 'diagnose' },
  { file: 'cairnly_doctor_fix.cmd', scenario: 'fix' },
  { file: 'cairnly_doctor_restart.cmd', scenario: 'restart' },
];

// Copied verbatim into the payload. The shared wrapper sits beside the
// launchers, and the two diagnostics scripts one folder above them. The stop
// entry ships in the same folder but is deliberately absent from LAUNCHERS: it
// is a folder convenience that must not appear in the Help menu.
const WRAPPER_FILE = 'cairnly_doctor_run.ps1';
const STOP_FILE = 'cairnly_doctor_stop.cmd';
const LAUNCHER_DIR_FILES = [...LAUNCHERS.map((entry) => entry.file), WRAPPER_FILE, STOP_FILE];
const SCRIPT_FILES = ['cairnly-doctor.ps1', 'cairnly-fix.ps1'];

function windowsSourceDir() {
  return path.resolve(__dirname, '..', '..', '..', 'scripts', 'diagnostics', 'windows');
}

// Under the repo's shared, gitignored <repo>/.generated - the same root
// release.mjs and build-runtime-pyapp.mjs stage into - and scoped by variant so
// two concurrent packaging or test processes cannot wipe each other's payload.
function defaultDestDir(variant) {
  return path.resolve(__dirname, '..', '..', '..', '.generated', 'desktop-diagnostics', String(variant));
}

/**
 * variant.cmd is the one generated file. It exists because cairnly-fix.ps1 defaults
 * -Variant to beta: a prod package that passed nothing would stop and restart
 * CairnlyBeta, and the same launcher source has to serve both packages.
 */
function buildVariantCmd(variant) {
  return [
    '@echo off',
    'rem Written by the packaging step: the variant this package was built for.',
    'rem cairnly-fix.ps1 defaults -Variant to beta, so without this file a prod',
    'rem package would restart the beta install instead of its own.',
    `set "CAIRNLY_DOCTOR_VARIANT=${variant}"`,
    '',
  ].join('\r\n');
}

function buildReadme({ variant, appName }) {
  return [
    'Cairnly Doctor - offline Windows diagnostics',
    '========================================',
    '',
    'Double-click one of these:',
    '',
    '  cairnly_doctor_diagnose.cmd   Collect diagnostics and write a report. Changes nothing.',
    '  cairnly_doctor_fix.cmd        The same diagnosis, then asks before each repair.',
    '  cairnly_doctor_restart.cmd    Restarts Cairnly until it can reach the network.',
    '  cairnly_doctor_stop.cmd        Stops Cairnly (this build only) and exits; starts nothing.',
    '',
    'The app\'s Help menu offers the same three entries under "Windows Diagnostics".',
    '',
    'Every run opens its own window and writes a session log to',
    '  %TEMP%\\cairnly-doctor-<date>-<time>\\',
    'which is the folder to attach to a support ticket.',
    '',
    'Diagnose and fix also write report.txt, logs\\ and system\\ into that folder, and',
    'a redacted bundle named <folder>.zip beside it. Restart is a restart loop and',
    'writes nothing itself, so its folder holds the session log and nothing else -',
    'run Diagnose as well when a restart needs a report.',
    '',
    'The bundle holds the report, the logs and the system state. It leaves the session',
    'log out on purpose: the launcher is still writing that file while the bundle is',
    'made, so it is the folder - not the bundle - that carries the full session.',
    '',
    'Session folders, and the bundles beside them, are removed once they are seven',
    'days old.',
    '',
    'Do not run cairnly_doctor_restart.cmd as administrator: an elevated Cairnly is refused',
    'the network on the machines this tool exists for.',
    '',
    `This package is the "${variant}" variant, so these entries only touch the`,
    `${appName} installation.`,
    '',
  ].join('\r\n');
}

/**
 * Stage everything the Windows installer drops into `<install dir>\diagnostics`.
 *
 * Returns the electron-builder FileSet for that folder, or throws before the
 * build rather than shipping a payload a launcher cannot run: a missing source
 * file, or a variant that cairnly-doctor.ps1 would reject, is a packaging bug.
 */
function prepareDesktopDiagnosticsPayload({
  variant,
  appName = 'Cairnly',
  sourceDir = windowsSourceDir(),
  destDir = defaultDestDir(variant),
} = {}) {
  if (!VARIANTS.includes(variant)) {
    throw new Error(
      `desktop diagnostics payload needs one of ${VARIANTS.join(', ')} as variant, got ${JSON.stringify(variant)}`,
    );
  }

  for (const file of LAUNCHER_DIR_FILES) {
    const source = path.join(sourceDir, file);
    if (!fs.existsSync(source)) {
      throw new Error(`desktop diagnostics launcher is missing: ${source}`);
    }
  }
  for (const file of SCRIPT_FILES) {
    const source = path.join(sourceDir, file);
    if (!fs.existsSync(source)) {
      throw new Error(`desktop diagnostics source is missing: ${source}`);
    }
  }

  // Rebuilt from scratch so a stale file from an earlier variant or an earlier
  // layout can never end up in the installer.
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });

  for (const file of LAUNCHER_DIR_FILES) {
    fs.copyFileSync(path.join(sourceDir, file), path.join(destDir, file));
  }
  for (const file of SCRIPT_FILES) {
    fs.copyFileSync(path.join(sourceDir, file), path.join(destDir, file));
  }

  fs.writeFileSync(path.join(destDir, 'variant.cmd'), buildVariantCmd(variant), 'utf8');
  fs.writeFileSync(path.join(destDir, 'README.txt'), buildReadme({ variant, appName }), 'utf8');

  return { from: destDir, to: 'diagnostics' };
}

// ─────────────────────────────────────────────────────────────────────────────
// macOS and Linux: per-platform payloads, staged into <resources>/diagnostics/<platform>
//
// The repository keeps a shared POSIX core (common/ - cairnly-doctor.sh, cairnly-fix.sh
// and the launcher) and two platform sets (macos/, linux/ - the entry points
// and platform.sh, the hook overrides that give each platform its launch
// behaviour and window hold). Both are staged FLAT into one folder per
// platform, so at install time a platform's folder is self-contained: the
// entry points find cairnly_doctor_run.sh beside them, and cairnly_platform_init finds
// platform.sh the same way. The macOS package stages only the macos set, the
// Linux package only the linux set, so each install carries exactly the
// behaviour that matches it.
// ─────────────────────────────────────────────────────────────────────────────

// The shared core: the doctor, the restart loop and the launcher. Every
// platform's payload stages all three, because every entry point execs the
// launcher and the launcher runs the doctor or the fix loop.
const POSIX_CORE_FILES = [
  'cairnly-doctor.sh',
  'cairnly-fix.sh',
  'cairnly_doctor_run.sh',
];

const PLATFORM_HOOK_FILE = 'platform.sh';
const POSIX_ENTRY_FILES = [
  'cairnly_doctor_diagnose.sh',
  'cairnly_doctor_fix.sh',
  'cairnly_doctor_restart.sh',
  'cairnly_doctor_stop.sh',
];
const MAC_EXTRA_FILES = [
  'cairnly_doctor_diagnose.command',
  'cairnly_doctor_fix.command',
  'cairnly_doctor_restart.command',
  'cairnly_doctor_stop.command',
];

// Kept as the historical name for callers and tests that still stage "the
// posix set" of one platform: the union of the core and both platform sets is
// what the old single folder used to carry.
const POSIX_FILES = [...POSIX_CORE_FILES, ...POSIX_ENTRY_FILES, ...MAC_EXTRA_FILES];

function posixSourceDir() {
  return path.resolve(__dirname, '..', '..', '..', 'scripts', 'diagnostics', 'common');
}

function macSourceDir() {
  return path.resolve(__dirname, '..', '..', '..', 'scripts', 'diagnostics', 'macos');
}

function linuxSourceDir() {
  return path.resolve(__dirname, '..', '..', '..', 'scripts', 'diagnostics', 'linux');
}

// Scoped by variant and platform for the same reason as the Windows payload:
// prod and beta can be staged in one workspace without one wiping the other's
// files. A sibling of the Windows folder, never inside it: win.extraFiles
// ships that folder whole, so a nested macos/ or linux/ would land in the
// Windows install.
function defaultPosixDestDir(variant, platform) {
  return path.resolve(
    __dirname, '..', '..', '..', '.generated', 'desktop-diagnostics', `${variant}-${platform}`,
  );
}

// variant.env is the POSIX counterpart of variant.cmd, and it exists for the same
// reason: cairnly-fix.sh defaults --variant to beta, so a prod package that passed
// nothing would stop and restart CairnlyBeta. The TMPDIR line exists because macOS
// gives every user a per-user temp root (/var/folders/...), so without it the
// session folder lands on a path nobody thinks of as "tmp" and cannot easily
// type; /tmp is where the POSIX README already tells people to look. It must be
// an `export`: the entry scripts source this file and then exec, and an
// unexported assignment does not cross that exec boundary.
function buildVariantEnv(variant) {
  return [
    '# Written by the packaging step: the variant this package was built for.',
    '# cairnly-fix.sh defaults --variant to beta, so without this file a prod',
    '# package would restart the beta install instead of its own.',
    `CAIRNLY_DOCTOR_VARIANT=${variant}`,
    '',
    '# Pin the session root to /tmp: macOS sets a per-user TMPDIR (/var/folders/...),',
    '# and the session folder belongs on the path the README names.',
    'export TMPDIR=/tmp',
    '',
  ].join('\n');
}

// One document, read rather than copied: the folder's own README is what ships, and
// packaging only frames it - where these entries are reachable from, and which
// installation this copy belongs to. A verbatim copy could not say the variant.
const POSIX_README_FILE = 'README.md';

function posixReadmeBody(sourceDir = posixSourceDir()) {
  return fs.readFileSync(path.join(sourceDir, POSIX_README_FILE), 'utf8').trimEnd();
}

function buildPosixReadme({ variant, appName, sourceDir = posixSourceDir() }) {
  return [
    'This folder is part of the Cairnly installation: the app opens these entries from',
    'its Help menu, under Diagnostics. The installation they belong to is the one',
    'recorded in variant.env beside the scripts.',
    '',
    posixReadmeBody(sourceDir),
    '',
    `This package is the "${variant}" variant, so these entries only touch the`,
    `${appName} installation.`,
    '',
  ].join('\n');
}

/**
 * Stage one platform's diagnostics folder: the shared POSIX core plus that
 * platform's entry points and hooks, flat, into
 * `<resources>/diagnostics/<platform>`.
 *
 * `platform` is 'macos' or 'linux'. Same contract and the same guarantees as
 * the Windows payload: a variant that cairnly-doctor.sh would reject, or a missing
 * source file, fails the build rather than shipping something a user cannot
 * run.
 */
function preparePlatformDiagnosticsPayload({
  platform,
  variant,
  appName = 'Cairnly',
  coreDir = posixSourceDir(),
  platformDir,
  destDir = defaultPosixDestDir(variant, platform),
} = {}) {
  if (!VARIANTS.includes(variant)) {
    throw new Error(
      `${platform} diagnostics payload needs one of ${VARIANTS.join(', ')} as variant, got ${JSON.stringify(variant)}`,
    );
  }
  if (!['macos', 'linux'].includes(platform)) {
    throw new Error(`posix diagnostics payload platform must be macos or linux, got ${JSON.stringify(platform)}`);
  }
  const resolvedPlatformDir = platformDir
    ?? (platform === 'macos' ? macSourceDir() : linuxSourceDir());

  const platformFiles = [...POSIX_ENTRY_FILES, PLATFORM_HOOK_FILE];
  if (platform === 'macos') platformFiles.push(...MAC_EXTRA_FILES);

  // The README is read rather than copied - packaging frames it for the installed
  // copy - but it is just as required: without it there is nothing to write.
  for (const file of [...POSIX_CORE_FILES, POSIX_README_FILE]) {
    const source = path.join(coreDir, file);
    if (!fs.existsSync(source)) {
      throw new Error(`posix diagnostics core source is missing: ${source}`);
    }
  }
  for (const file of platformFiles) {
    const source = path.join(resolvedPlatformDir, file);
    if (!fs.existsSync(source)) {
      throw new Error(`${platform} diagnostics source is missing: ${source}`);
    }
  }

  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });

  for (const file of [...POSIX_CORE_FILES, ...platformFiles]) {
    const source = platformFiles.includes(file) && !POSIX_CORE_FILES.includes(file)
      ? path.join(resolvedPlatformDir, file)
      : path.join(coreDir, file);
    const dest = path.join(destDir, file);
    fs.copyFileSync(source, dest);
    // copyFile does not promise the mode, and a .command without its executable
    // bit is not something Terminal will open.
    fs.chmodSync(dest, 0o755);
  }

  fs.writeFileSync(path.join(destDir, 'variant.env'), buildVariantEnv(variant), 'utf8');
  fs.writeFileSync(path.join(destDir, POSIX_README_FILE), buildPosixReadme({ variant, appName, sourceDir: coreDir }), 'utf8');

  return { from: destDir, to: `diagnostics/${platform}` };
}

function prepareMacDiagnosticsPayload(options) {
  return preparePlatformDiagnosticsPayload({ ...options, platform: 'macos' });
}

function prepareLinuxDiagnosticsPayload(options) {
  return preparePlatformDiagnosticsPayload({ ...options, platform: 'linux' });
}

module.exports = {
  LAUNCHERS,
  LAUNCHER_DIR_FILES,
  MAC_EXTRA_FILES,
  POSIX_CORE_FILES,
  POSIX_ENTRY_FILES,
  POSIX_FILES,
  POSIX_README_FILE,
  PLATFORM_HOOK_FILE,
  SCRIPT_FILES,
  STOP_FILE,
  VARIANTS,
  WRAPPER_FILE,
  buildPosixReadme,
  buildReadme,
  buildVariantCmd,
  buildVariantEnv,
  defaultDestDir,
  defaultPosixDestDir,
  diagnosticsSourceDir: windowsSourceDir,
  linuxSourceDir,
  macSourceDir,
  posixReadmeBody,
  posixSourceDir,
  windowsSourceDir,
  prepareDesktopDiagnosticsPayload,
  prepareLinuxDiagnosticsPayload,
  prepareMacDiagnosticsPayload,
  preparePlatformDiagnosticsPayload,
};
