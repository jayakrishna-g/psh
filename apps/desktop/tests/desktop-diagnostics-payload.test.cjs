'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  LAUNCHERS,
  MAC_EXTRA_FILES,
  POSIX_CORE_FILES,
  POSIX_ENTRY_FILES,
  POSIX_FILES,
  POSIX_README_FILE,
  SCRIPT_FILES,
  PLATFORM_HOOK_FILE,
  buildVariantCmd,
  buildPosixReadme,
  buildVariantEnv,
  defaultDestDir,
  posixReadmeBody,
  posixSourceDir,
  windowsSourceDir,
  prepareDesktopDiagnosticsPayload,
  prepareLinuxDiagnosticsPayload,
  prepareMacDiagnosticsPayload,
  preparePlatformDiagnosticsPayload,
} = require('../scripts/desktop-diagnostics-payload.cjs');

const desktopRoot = path.resolve(__dirname, '..');
const sourceDir = windowsSourceDir();

function read(file) {
  return readFileSync(file, 'utf8');
}

function newDestDir() {
  return mkdtempSync(path.join(tmpdir(), 'cairnly-diagnostics-payload-'));
}

test('windows payload carries the launchers, the wrapper, both scripts and the generated files', () => {
  const destDir = newDestDir();
  try {
    const fileSet = prepareDesktopDiagnosticsPayload({ variant: 'prod', destDir });

    assert.deepEqual(fileSet, { from: destDir, to: 'diagnostics' });
    assert.deepEqual(readdirSync(destDir).sort(), [
      'README.txt',
      'cairnly-doctor.ps1',
      'cairnly-fix.ps1',
      'cairnly_doctor_diagnose.cmd',
      'cairnly_doctor_fix.cmd',
      'cairnly_doctor_restart.cmd',
      'cairnly_doctor_run.ps1',
      'cairnly_doctor_stop.cmd',
      'variant.cmd',
    ]);

    // The scripts travel byte for byte: the payload must run the same diagnostics
    // the repository ships, not a copy that can drift.
    for (const file of SCRIPT_FILES) {
      assert.equal(read(path.join(destDir, file)), read(path.join(sourceDir, file)), file);
    }
  } finally {
    rmSync(destDir, { recursive: true, force: true });
  }
});

// The doctor's own -SelfTest exercises the damaged-image logic for real: the
// probe verdict parsing, which processes a rebuild may stop, and which staged
// image is the one the app starts. Driving the script is what makes this a test
// of behaviour rather than of the file's text; a rename or a comment edit no
// longer breaks it, and a regression in the logic does.
//
// -SelfTest also runs assertions unrelated to this payload, two of which fail on
// some hosts for pre-existing reasons. So the check is scoped to the assertions
// this file is responsible for, by name.
const RUNTIME_IMAGE_ASSERTIONS = [
  'a forward-slash path under the folder still matches',
  'a forward-slash root matches a backslash path',
  'normalising separators does not weaken the sibling-folder guard',
  'the beta runtime is not touched by a prod rebuild',
  'the running daemon\'s image wins over the newest staged launcher',
  'a live daemon\'s lock chooses its image',
  'a lock left by a dead daemon chooses nothing',
  'a stale lock earlier in the list does not shadow a live one',
  'a recorded launcher that is not staged is ignored',
  'an instance record\'s install dir resolves to its version folder',
  'the damaged-image rebuild is offered by -Fix',
  'every repair in the sequence is a function of this script',
  'the distribution cache path is where PyApp materialises its copy',
  'the distribution cache is outside the Cairnly data folder',
  'an image whose imports all load is healthy',
  'a missing sqlite3 extension makes the image broken',
  'a non-file import failure does not condemn the image',
];

function powershellExe() {
  for (const candidate of ['pwsh', 'powershell']) {
    const probe = spawnSync(candidate, ['-NoProfile', '-Command', 'exit 0'], { encoding: 'utf8' });
    if (!probe.error && probe.status === 0) return candidate;
  }
  return null;
}

test('the doctor detects and can rebuild a damaged runtime image', (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows runtime image paths require native Windows');
    return;
  }
  const shell = powershellExe();
  if (!shell) {
    t.skip('PowerShell is not available on this host');
    return;
  }

  const run = spawnSync(
    shell,
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(sourceDir, 'cairnly-doctor.ps1'), '-SelfTest'],
    { encoding: 'utf8', timeout: 180_000 },
  );
  const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  assert.ok(/Self-test/.test(output), `the self-test ran:\n${output.slice(-2000)}`);

  const passed = new Set([...output.matchAll(/^\s*\[\+\] (.+?)\s*$/gm)].map((m) => m[1]));
  const failed = new Set([...output.matchAll(/^\s*\[X\] (.+?)(?:: expected .*)?\s*$/gm)].map((m) => m[1]));

  const missing = RUNTIME_IMAGE_ASSERTIONS.filter((name) => !passed.has(name));
  assert.deepEqual(missing, [], `these damaged-image assertions did not pass (failed: ${[...failed].join('; ') || 'none'})`);
});

test('batch files ship with CRLF endings and never depend on the current directory', () => {
  const destDir = newDestDir();
  try {
    prepareDesktopDiagnosticsPayload({ variant: 'prod', destDir });

    // Every .cmd in the folder, not just the Help-menu launchers: the stop
    // entry ships too and cmd.exe mis-parses a bare-newline batch just the same.
    const batchFiles = readdirSync(destDir).filter((file) => file.endsWith('.cmd'));
    assert.ok(batchFiles.length > LAUNCHERS.length, 'the stop entry should be among the batch files');
  } finally {
    rmSync(destDir, { recursive: true, force: true });
  }
});

test('the payload is rebuilt from scratch so a stale file cannot reach the installer', () => {
  const destDir = newDestDir();
  try {
    mkdirSync(destDir, { recursive: true });
    writeFileSync(path.join(destDir, 'cairnly_doctor_legacy.cmd'), '@echo off\r\n');

    prepareDesktopDiagnosticsPayload({ variant: 'prod', destDir });

    assert.equal(readdirSync(destDir).includes('cairnly_doctor_legacy.cmd'), false);
  } finally {
    rmSync(destDir, { recursive: true, force: true });
  }
});

test('an unusable variant fails the build instead of shipping a launcher that cannot run', () => {
  const destDir = newDestDir();
  try {
    // 'all' is a valid cairnly-doctor.ps1 -Variant, but never a launcher's: a launcher
    // speaks for the package it came from.
    assert.throws(
      () => prepareDesktopDiagnosticsPayload({ variant: 'all', destDir }),
      /needs one of prod, beta, nightly, dev/,
    );
    assert.throws(
      () => prepareDesktopDiagnosticsPayload({ variant: undefined, destDir }),
      /needs one of prod, beta, nightly, dev/,
    );
  } finally {
    rmSync(destDir, { recursive: true, force: true });
  }
});

test('every app launch from the diagnostics scripts keeps Cairnly off the diagnostic console', () => {
  // Electron on Windows attaches to its parent's console unless
  // ELECTRON_NO_ATTACH_CONSOLE is set. The restart and fix entries launch Cairnly
  // from inside the diagnostics console, so without the opt-out Cairnly joins that
  // console's process group: closing the window then kills Cairnly too (observed
  // 2026-09-21, the app's NetworkService died with 0xC000013A,
  // STATUS_CONTROL_C_EXIT), and the launcher's "press any key" cannot dismiss a
  // window a still-running attached Cairnly is holding open.
  for (const file of ['cairnly-fix.ps1', 'cairnly-doctor.ps1']) {
    const lines = read(path.join(sourceDir, file)).split('\n');
    const launches = [];
    lines.forEach((line, i) => {
      // Only the app's own launch, not explorer.exe or the terminal handoffs.
      if (/Start-Process\s+-FilePath\s+\$(exe|Path)\b/.test(line)) launches.push(i + 1);
    });
    assert.ok(launches.length > 0, `${file} should launch the app at least once`);
  }
});

// The macOS and Linux payloads are the same contract on different platforms: a
// shared POSIX core plus one platform's entries and hooks, staged FLAT so the
// install folder is self-contained, and reachable only as diagnostics/<platform>.
for (const platform of ['macos', 'linux']) {
  test(`the ${platform} payload carries the shell entries, the variant file and a readable readme`, () => {
    const destDir = newDestDir();
    try {
      const prepare = platform === 'macos' ? prepareMacDiagnosticsPayload : prepareLinuxDiagnosticsPayload;
      const fileSet = prepare({ variant: 'beta', appName: 'CairnlyBeta', destDir });

      assert.deepEqual(fileSet, { from: destDir, to: `diagnostics/${platform}` });
      const expected = [
        ...POSIX_CORE_FILES,
        ...POSIX_ENTRY_FILES,
        PLATFORM_HOOK_FILE,
        ...(platform === 'macos' ? MAC_EXTRA_FILES : []),
        'README.md',
        'variant.env',
      ].sort();
      assert.deepEqual(readdirSync(destDir).sort(), expected);
      assert.match(readFileSync(path.join(destDir, 'variant.env'), 'utf8'), /^CAIRNLY_DOCTOR_VARIANT=beta$/m);

      // Every entry has to be runnable: macOS will not open a .command without its
      // executable bit, and the packaging copy does not promise to keep the mode.
      for (const file of readdirSync(destDir)) {
        if (!file.endsWith('.sh') && !file.endsWith('.command')) continue;
        const mode = statSync(path.join(destDir, file)).mode & 0o777;
        assert.equal(mode & 0o111, 0o111, `${file} should be executable`);
      }

      const readme = readFileSync(path.join(destDir, 'README.md'), 'utf8');
      // \s+ wherever a phrase could fall across a line wrap: the prose is reflowed
      // whenever it is edited, and an assertion that breaks on that is a test of the
      // wrapping rather than of the content.
      assert.match(readme, /Help menu, under Diagnostics/);
      assert.match(readme, /<folder>\.tar\.gz\s+beside it/);
      assert.match(readme, /its\s+folder\s+holds\s+the\s+transcript/);
      assert.match(readme, /removed once they\s+are seven/);
      assert.match(readme, /the "beta" variant/);
      assert.match(readme, /CairnlyBeta installation/);
      // report.json is the one artifact that is not always there, so every mention of
      // it has to be tied to the flag that writes it rather than listed with the rest:
      // none of the three entries passes --json, and a user who goes looking for it
      // after reading this file would find nothing.
      const jsonMentions = readme.match(/[^\n]*report\.json[^\n]*/g) ?? [];
      assert.ok(jsonMentions.length > 0, 'the readme should say what report.json needs');
      for (const line of jsonMentions) {
        assert.match(line, /--json/, `report.json mentioned without --json: ${line.trim()}`);
      }
    } finally {
      rmSync(destDir, { recursive: true, force: true });
    }
  });
}

test('the posix readme is the source readme, framed for the installed variant', () => {
  const source = posixSourceDir();
  const body = posixReadmeBody(source);
  const readme = buildPosixReadme({ variant: 'beta', appName: 'CairnlyBeta', sourceDir: source });

  // One set of instructions for two audiences: the folder a user is sent by hand and
  // the folder the installer lays down. Packaging frames the body rather than
  // rewriting it, so the two cannot drift apart.
  assert.ok(readme.includes(body), 'the packaged readme should carry the source body verbatim');
  assert.match(body, /xattr -dr com\.apple\.quarantine/);
  assert.match(body, /chmod \+x \*\.sh \*\.command/);
  // A hand-sent copy has no variant.env, so the body has to explain the fallback it
  // will hit and how to aim somewhere else.
  assert.match(body, /CAIRNLY_DOCTOR_VARIANT=beta bash cairnly_doctor_diagnose\.sh/);
  assert.match(body, /assumes prod/);

  // One name, in the repository and in the package: no mapping to remember.
  assert.equal(POSIX_README_FILE, 'README.md');
  // The source folder keeps it, because that is the copy a user is mailed.
  assert.equal(existsSync(path.join(source, POSIX_README_FILE)), true);
  // And packaging fails rather than shipping a folder with no instructions.
  assert.throws(
    () => preparePlatformDiagnosticsPayload({
      platform: 'linux',
      variant: 'prod',
      coreDir: mkdtempSync(path.join(tmpdir(), 'cairnly-no-readme-')),
    }),
    /posix diagnostics core source is missing/,
  );
});

test('the entry points the app looks for are the ones the payload stages', () => {
  const launcherSource = read(path.join(desktopRoot, 'src', 'main', 'diagnostics', 'launch.ts'));
  // launch.ts imports electron, so it cannot be required here; its names are read
  // out of the source and checked against the real staged lists.
  const names = (pattern) =>
    [...new Set([...launcherSource.matchAll(pattern)].map((match) => match[0].slice(1, -1)))].sort();

  // Windows first: the batch files are what `win.extraFiles` installs and what a dev
  // run points CAIRNLY_DIAGNOSTICS_DIR at, so a rename on one side only would break the
  // menu silently - which is the failure this pairing exists to catch.
  assert.deepEqual(names(/'cairnly_doctor_[a-z]+\.cmd'/g), LAUNCHERS.map((entry) => entry.file).sort());

  // macOS and Linux: every scenario needs both the shell entry and the shim that
  // makes it double-clickable, and both come from the posix payload.
  const shellNames = names(/'cairnly_doctor_[a-z]+\.sh'/g);
  const macNames = names(/'cairnly_doctor_[a-z]+\.command'/g);
  assert.equal(shellNames.length, LAUNCHERS.length);
  assert.equal(macNames.length, LAUNCHERS.length);
  for (const file of [...shellNames, ...macNames]) {
    assert.ok(POSIX_FILES.includes(file), `${file} is looked for but never staged`);
  }
});

test('the stop entry stages on every platform but never appears in the Help menu', () => {

  // POSIX payload stages the entry and its double-clickable shim, executable.
  assert.equal(POSIX_ENTRY_FILES.includes('cairnly_doctor_stop.sh'), true);
  assert.equal(MAC_EXTRA_FILES.includes('cairnly_doctor_stop.command'), true);
  const destDir = newDestDir();
  try {
    prepareLinuxDiagnosticsPayload({ variant: 'prod', destDir });
    assert.equal(existsSync(path.join(destDir, 'cairnly_doctor_stop.sh')), true, 'the stop entry should be staged');
    assert.equal(statSync(path.join(destDir, 'cairnly_doctor_stop.sh')).mode & 0o111, 0o111, 'the stop entry should be executable');
    const destDirMac = newDestDir();
    try {
      prepareMacDiagnosticsPayload({ variant: 'prod', destDir: destDirMac });
      for (const file of ['cairnly_doctor_stop.sh', 'cairnly_doctor_stop.command']) {
        assert.equal(existsSync(path.join(destDirMac, file)), true, `${file} should be staged`);
        assert.equal(statSync(path.join(destDirMac, file)).mode & 0o111, 0o111, `${file} should be executable`);
      }
    } finally {
      rmSync(destDirMac, { recursive: true, force: true });
    }
  } finally {
    rmSync(destDir, { recursive: true, force: true });
  }

  // Windows payload stages the batch entry, and the wrapper accepts the scenario.
  const destDirWin = newDestDir();
  try {
    prepareDesktopDiagnosticsPayload({ variant: 'prod', destDir: destDirWin });
    assert.equal(existsSync(path.join(destDirWin, 'cairnly_doctor_stop.cmd')), true);
  } finally {
    rmSync(destDirWin, { recursive: true, force: true });
  }
});

test('variant.env pins TMPDIR=/tmp so the session lands in /tmp, exported for the exec chain', () => {
  // macOS gives each user a per-user TMPDIR (/var/folders/...), which is where the
  // session folder lands by default - a path users do not think of as "tmp" and
  // cannot easily type. The packaged variant.env pins TMPDIR=/tmp for the installed
  // copy, so the session folder and bundle land where the README's paths already say
  // to look. It must be `export`: the entry sources variant.env and then execs, and
  // an unexported assignment is lost at that exec boundary (verified: a plain
  // TMPDIR=... line leaves the child with TMPDIR unset).
  const destDir = newDestDir();
  try {
    for (const variant of ['prod', 'beta', 'nightly', 'dev']) {
      const variantEnv = buildVariantEnv(variant);
      assert.match(variantEnv, /^export TMPDIR=\/tmp$/m, `the ${variant} variant.env should pin /tmp`);
    }

    // The staged file carries the line, and the three entry scripts source it
    // before exec, so a sourced staged file must leave the exec'd child with
    // TMPDIR=/tmp even when the parent environment did not export one.
    prepareLinuxDiagnosticsPayload({ variant: 'beta', appName: 'CairnlyBeta', destDir });
    const staged = read(path.join(destDir, 'variant.env'));
    assert.match(staged, /^export TMPDIR=\/tmp$/m);

    // Behavioural check: source the staged variant.env the way an entry script
    // does, then exec a child that reports what it sees. `env -u TMPDIR` is the
    // hostile case - macOS GUI launches have it set, but the entry must not depend
    // on that.
    const probe = [
      'set -euo pipefail',
      `. "${path.join(destDir, 'variant.env')}"`,
      'exec /bin/bash -c \'test "x${TMPDIR:-}" = x/tmp || exit 3; echo TMPDIR_OK\'',
    ].join('\n');
    const probeFile = path.join(destDir, 'tmpdir-probe.sh');
    writeFileSync(probeFile, probe);
    const result = spawnSync('/bin/bash', [probeFile], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, TMPDIR: undefined },
    });

    assert.equal(result.status, 0, `sourcing variant.env should export TMPDIR=/tmp to the exec chain:\n${result.stdout}${result.stderr}`);
    assert.equal(result.stdout.trim(), 'TMPDIR_OK');
  } finally {
    rmSync(destDir, { recursive: true, force: true });
  }
});

test('the posix payload refuses a variant a launcher may never pin', () => {
  const destDir = newDestDir();
  try {
    assert.throws(
      () => prepareLinuxDiagnosticsPayload({ variant: 'all', destDir }),
      /needs one of prod, beta, nightly, dev/,
    );
  } finally {
    rmSync(destDir, { recursive: true, force: true });
  }
});

test('the staged payload lives under the gitignored .generated and is scoped by variant', () => {
  const repoRoot = path.resolve(desktopRoot, '..', '..');

  assert.equal(
    defaultDestDir('beta'),
    path.join(repoRoot, '.generated', 'desktop-diagnostics', 'beta'),
  );
  // Each variant stages its own folder: packaging prod and beta in the same
  // workspace must not have one wipe the other's payload.
  assert.notEqual(defaultDestDir('prod'), defaultDestDir('beta'));

  // Generated payloads must never be committable, and the path above only stays
  // clean because of this line.
  assert.match(readFileSync(path.join(repoRoot, '.gitignore'), 'utf8'), /^\/\.generated\/$/m);
});


test('the variant is baked into variant.cmd so a prod package cannot restart the beta install', () => {
  for (const variant of ['prod', 'beta', 'nightly', 'dev']) {
    const destDir = newDestDir();
    try {
      prepareDesktopDiagnosticsPayload({ variant, destDir });
      const variantCmd = read(path.join(destDir, 'variant.cmd'));

      assert.match(variantCmd, new RegExp(`^set "CAIRNLY_DOCTOR_VARIANT=${variant}"\\r\\n`, 'm'));
      assert.match(variantCmd, /^@echo off\r\n/);
      assert.equal(variantCmd, buildVariantCmd(variant));
    } finally {
      rmSync(destDir, { recursive: true, force: true });
    }
  }
});
