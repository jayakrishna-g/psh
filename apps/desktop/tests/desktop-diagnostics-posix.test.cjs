/**
 * The POSIX diagnostics are shell scripts, so nothing else in this suite would
 * notice them breaking. These tests run them for real: the doctor's own
 * assertions, a hermetic local pass, and the launcher's refusal to guess a
 * variant.
 *
 * The network checks are skipped on purpose - a test that needs the corporate
 * gateway is a test that fails on a plane - but everything that reads the local
 * machine still runs, which is what catches the shell-level mistakes
 * (unbound variables under `set -u`, a pipeline that ends on a non-zero status,
 * an artifact written to the wrong path).
 */

const { spawn, spawnSync } = require('node:child_process');
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { POSIX_FILES } = require('../scripts/desktop-diagnostics-payload.cjs');

const desktopRoot = path.resolve(__dirname, '..');
const diagnosticsRoot = path.resolve(desktopRoot, '..', '..', 'scripts', 'diagnostics');
const commonDir = path.join(diagnosticsRoot, 'common');
const macDir = path.join(diagnosticsRoot, 'macos');
const linuxDir = path.join(diagnosticsRoot, 'linux');
const doctor = path.join(commonDir, 'cairnly-doctor.sh');
const launcher = path.join(commonDir, 'cairnly_doctor_run.sh');

// A writable spot for the one-off probe script; cleaned up by each test that
// uses it so a leftover never masks a later failure.
function tmpdirSafe() {
  return mkdtempSync(path.join(tmpdir(), 'cairnly-doctor-probe-'));
}

// The scripts target bash 3.2 because that is what macOS ships. Windows has no
// bash and the package does not carry one, so there is nothing to assert there.
const supported = process.platform !== 'win32' && existsSync('/bin/bash');

// Hang guards, not deadlines: a passing probe returns in seconds, but its ps
// scans and script sourcing slow down many times over on a busy CI host.
const PROBE_TIMEOUT_MS = 120_000;

function run(script, args, env = {}) {
  return spawnSync('/bin/bash', [script, ...args], {
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS,
    env: { ...process.env, ...env },
  });
}

// Busy helpers for probes that need a bounded wait on a file or a pid: the
// suite is synchronous, so both poll with a synchronous shell round-trip.
function sleepMs(ms) {
  return new Promise((resolve) => {
    const s = spawn('/bin/sleep', [String(ms / 1000)], { stdio: 'ignore' });
    s.on('exit', resolve);
  });
}
function processExists(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  const probe = spawnSync('/bin/kill', ['-0', String(pid)]);
  return probe.status === 0;
}

// A bounded condition wait for the synchronous probes: polls a synchronous
// predicate every 200ms until it is true or the deadline passes, and fails the
// test with `message` on timeout rather than waiting forever.
function waitFor(predicate, timeoutMs, message = 'condition not met in time') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) assert.fail(message);
    spawnSync('/bin/sleep', ['0.2']);
  }
}

// Pids of fake app processes a probe has started and deliberately left
// running (to prove survival). Best-effort kill at process exit: nothing here
// is user data, only probe fakes.
const processKills = [];
process.on('exit', () => {
  for (const pid of processKills) {
    killProbeGroup(pid);
  }
});
// Register a fake process pid for the best-effort SIGKILL at suite exit. The
// probes that must survive to prove something (a detached fake app, the
// TERM-immortal probe) leak as orphans if an assert fires or the run is
// interrupted between spawn and reaping - orphaned probe.sh processes were
// found idling on this machine after interrupted suite runs.
function trackProbeProcess(pid) {
  if (Number.isFinite(pid) && pid > 0) processKills.push(pid);
}
// Kill a probe by its process GROUP: the probes run `detached: true`, so the
// probe shell leads its own group - but killing the shell alone orphans its
// own background children (the immortal probe spins a `while/sleep` child),
// which then idle on the machine. The negative pid reaches the whole group.
function killProbeGroup(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return;
  try { process.kill(-pid, 'SIGKILL'); } catch { /* group already gone */ }
}
test('the posix doctor and launcher ship as shell scripts', { skip: !supported }, () => {
  // The core three in common/, and every shell file in the two platform sets:
  // entries, .command shims and the platform hook files all carry the same
  // shebang-and-mode contract.
  const shellFiles = [
    doctor,
    launcher,
    path.join(commonDir, 'cairnly-fix.sh'),
    ...readdirSync(macDir).filter((f) => f.endsWith('.sh') || f.endsWith('.command')).map((f) => path.join(macDir, f)),
    ...readdirSync(linuxDir).filter((f) => f.endsWith('.sh')).map((f) => path.join(linuxDir, f)),
  ];
  for (const file of shellFiles) {
    assert.equal(existsSync(file), true, `${file} should exist`);
    // 0o111 rather than 0o755: the repository checkout mode is what matters, and
    // a stricter check would fail on a differently-umasked checkout.
    assert.notEqual(statSync(file).mode & 0o111, 0, `${file} should be executable`);
  }
});

test('the posix doctor self-test passes on this machine', { skip: !supported }, () => {
  const result = run(doctor, ['--self-test']);

  assert.equal(result.status, 0, `self-test failed:\n${result.stdout}${result.stderr}`);
  // The count is printed rather than asserted: assertions that need a binary
  // present are skipped, and a hardcoded number would rot.
  assert.match(result.stdout, /All \d+ self-tests passed\./);
  assert.doesNotMatch(result.stdout, /self-tests failed/);
});

test('the posix doctor writes the report and the bundle beside each other', { skip: !supported }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cairnly-doctor-test-'));
  const outDir = path.join(dir, 'session');
  try {
    const result = run(doctor, [
      '--skip-network',
      '--collect-logs',
      '--json',
      '--output-dir', outDir,
    ]);

    // Exit 1 means the doctor found problems on this machine (a CI host has no
    // Cairnly install at all); the report records them. Only 2 (usage) or a crash
    // means it did not run.
    assert.ok([0, 1].includes(result.status), `doctor failed:\n${result.stdout}${result.stderr}`);

    // --collect-logs writes the report even when nothing failed, which is what
    // makes this test independent of the state of the machine.
    for (const entry of ['report.txt', 'report.json', 'logs', 'system']) {
      assert.equal(existsSync(path.join(outDir, entry)), true, `${entry} should have been written`);
    }

    // The bundle is the session folder's sibling, not a child of it. Anything
    // that puts it inside would double-count it in the next run's bundle.
    assert.equal(existsSync(`${outDir}.tar.gz`), true, 'the bundle should sit beside the folder');
    assert.equal(existsSync(path.join(outDir, `${path.basename(outDir)}.tar.gz`)), false);

    const report = readFileSync(path.join(outDir, 'report.txt'), 'utf8');
    assert.match(report, /Cairnly POSIX doctor/);
    assert.match(report, /== Root causes ==/);
    assert.match(report, /== Findings ==/);
    // Nothing is reported as a lock file's raw contents: the transport token in
    // a runtime.lock must never reach the report.
    assert.doesNotMatch(report, /"token"\s*:\s*(?!<redacted>)/);

    const parsed = JSON.parse(readFileSync(path.join(outDir, 'report.json'), 'utf8'));
    assert.equal(Array.isArray(parsed.findings), true);
    assert.equal(typeof parsed.summary.fail, 'number');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(`${outDir}.tar.gz`, { force: true });
  }
});

test('the posix bundle leaves the launcher transcript out of the archive', { skip: !supported }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cairnly-doctor-bundle-'));
  const outDir = path.join(dir, 'session');
  const transcript = path.join(outDir, 'session.log');
  const transcriptText = 'transcript line one\ntranscript line two\n';
  const sessionName = path.basename(outDir);
  try {
    // The launcher creates this folder and writes session.log into it while the
    // doctor runs, which is the state the bundle has to survive on both platforms.
    // Recreate it here, plus a bystander file to prove the exclusion is one name
    // and not a filter on file types.
    mkdirSync(outDir, { recursive: true });
    writeFileSync(transcript, transcriptText);
    writeFileSync(path.join(outDir, 'bystander.txt'), 'still bundled\n');

    const result = run(doctor, ['--skip-network', '--collect-logs', '--output-dir', outDir]);
    // As above: 1 is findings about this machine, not a doctor that did not run.
    assert.ok([0, 1].includes(result.status), `doctor failed:\n${result.stdout}${result.stderr}`);

    const listing = spawnSync('tar', ['-tzf', `${outDir}.tar.gz`], { encoding: 'utf8' });
    assert.equal(listing.status, 0, `tar failed: ${listing.stderr}`);
    const members = listing.stdout.split('\n').filter(Boolean);

    // The transcript is the one member a launcher keeps unreadable for the whole
    // run, so it is the one member left out - and leaving it out is what keeps the
    // archive writable.
    assert.equal(
      members.includes(`${sessionName}/session.log`),
      false,
      'session.log belongs in the folder, not in the bundle',
    );
    for (const member of ['report.txt', 'bystander.txt', 'logs/', 'system/system.txt']) {
      assert.ok(members.includes(`${sessionName}/${member}`), `${member} should still be in the bundle`);
    }

    // "Not in the bundle" must not mean "cleaned up": the launcher's transcript is
    // left exactly as it was, neither read back nor rewritten nor removed.
    assert.equal(readFileSync(transcript, 'utf8'), transcriptText);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(`${outDir}.tar.gz`, { force: true });
  }
});

test('the posix doctor rejects a variant it cannot act on', { skip: !supported }, () => {
  const result = run(doctor, ['--variant', 'nonsense', '--skip-network']);

  assert.equal(result.status, 2);
  assert.match(result.stderr + result.stdout, /--variant must be one of prod, beta, nightly, dev, all/);
});

test('the launcher assumes prod when nothing records the variant, and refuses to restart on it', { skip: !supported }, () => {
  // No variant.env beside the sources - the state a folder sent by hand is in - and
  // no terminal, which is how this test runs. Restart is the scenario that stops and
  // relaunches an installation, so it must not act on an assumption: it reports what
  // it assumed and stops. Nothing is started, so nothing else has to be cleaned up.
  const result = run(launcher, ['--scenario', 'restart'], { CAIRNLY_DOCTOR_VARIANT: '' });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /assuming prod/);
  assert.match(result.stderr, /Refusing to restart prod on an assumption/);
  assert.match(result.stderr, /nothing was changed/);
});

test('sourcing the doctor leaves the curl switch usable by cairnly-fix', { skip: !supported }, () => {
  // cairnly-fix.sh sources cairnly-doctor.sh for the helpers it shares, and its runtime
  // verdict calls http_get, whose first line is a guard on CAIRNLY_HAVE_CURL. The
  // doctor sets that switch in run_checks(), which the restart scenario never
  // runs: an inherited 0 meant every verdict came back "no-answer" without the
  // HTTP request ever being made, so the restart loop kept killing a healthy
  // install. Sourcing must leave the switch ready to use.
  const probe = [
    'set -euo pipefail',
    `. "${commonDir}/cairnly-doctor.sh"`,
    'if [ "${CAIRNLY_HAVE_CURL}" != "1" ]; then',
    '  echo "CAIRNLY_HAVE_CURL=${CAIRNLY_HAVE_CURL}" >&2',
    '  exit 1',
    'fi',
  ].join('\n');
  const probeFile = path.join(tmpdirSafe(), 'cairnly-doctor-source-probe.sh');
  writeFileSync(probeFile, probe);
  try {
    const result = run(probeFile, []);

    assert.equal(result.status, 0, `source-time curl detection failed:\n${result.stdout}${result.stderr}`);
  } finally {
    rmSync(path.dirname(probeFile), { recursive: true, force: true });
  }
});

test('the launcher survives sweeping a session folder it wrote earlier', { skip: !supported }, () => {
  // The launcher's first act is the seven-day sweep, which stats every
  // cairnly-doctor-* folder already in the temp root and does arithmetic on the
  // result. Nothing is ever older than seven days here, so nothing is removed -
  // but the arithmetic still runs, and a non-numeric mtime aborts the whole run
  // under `set -euo pipefail` before a single check has run. That is the failure
  // a user sees as "the terminal flashes and closes": the window is real, the run
  // is not.
  //
  // The session folder is seeded by hand rather than written by a first launch, so
  // the assertion costs one run: the folder's shape is the launcher's own, and it
  // is the sweep's arithmetic that is under test, not the second launch.
  const root = mkdtempSync(path.join(tmpdir(), 'cairnly-doctor-sweep-'));
  const seeded = path.join(root, 'cairnly-doctor-20200101-000000');
  try {
    mkdirSync(seeded, { recursive: true });
    writeFileSync(path.join(seeded, 'session.log'), 'a previous run\n');

    const result = run(launcher, ['--scenario', 'diagnose', '--variant', 'prod'], { TMPDIR: root });

    assert.equal(result.status, 0, `the run failed:\n${result.stdout}${result.stderr}`);
    // A run that died in the sweep never reaches its own summary. Asserting on the
    // real end-of-run output is what distinguishes "survived the sweep" from
    // "exited zero for some other reason".
    assert.match(result.stdout, /Collect diagnostics finished with exit code/);
    assert.doesNotMatch(result.stdout + result.stderr, /unbound variable/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the launcher holds the window open on a terminal, and never blocks without one', { skip: !supported }, () => {
  // On Linux there is no Terminal.app to keep the window: the emulator closes as
  // soon as the script exits. Windows' .cmd has an explicit `pause` for this; the
  // POSIX launcher had nothing, so a user's window vanished before the report could
  // be read. macOS is deliberately left alone - Terminal keeps the window of a
  // .command open - so the hold is gated on the host being Linux as well as on a
  // terminal being attached, and this test pins both halves of that.
  //
  // `script` gives the launcher a real pty. Without it the run has no terminal and
  // the hold must do nothing at all, which the second half asserts on every platform.
  const root = mkdtempSync(path.join(tmpdir(), 'cairnly-doctor-hold-'));
  try {
    // The pty, with an Enter queued so the hold is satisfied rather than waited on.
    // GNU and BSD `script` share no invocation: GNU takes `-qec <command> <file>`
    // and returns the child's status; BSD (macOS) takes `[-q] <file> <command...>`
    // and has no `-e`. So the argv is built per platform instead of assuming GNU.
    const argv = ['/bin/bash', launcher, '--scenario', 'diagnose', '--variant', 'prod'];
    const ptyArgv = process.platform === 'darwin'
      ? ['-q', '/dev/null', ...argv]
      : ['-qec', argv.map((part) => `'${part}'`).join(' '), '/dev/null'];
    // BSD `script` reads terminal settings from its stdin and fails on the socket
    // Node uses for `input`. macOS never prompts, so it gets /dev/null instead.
    const stdin = process.platform === 'darwin'
      ? { stdio: ['ignore', 'pipe', 'pipe'] }
      : { input: '\n' };
    const held = spawnSync('script', ptyArgv, {
      encoding: 'utf8',
      ...stdin,
      timeout: PROBE_TIMEOUT_MS,
      env: { ...process.env, TMPDIR: root },
    });
    assert.equal(held.status, 0, `the pty run failed:\n${held.stdout}${held.stderr}`);
    // The run itself must have completed either way: the prompt is added after the
    // summary, never instead of it.
    assert.match(held.stdout, /Collect diagnostics finished with exit code/);

    if (process.platform === 'darwin') {
      // macOS keeps the window itself, so a prompt here would be an extra keypress
      // for nothing - the gate on `uname` is what prevents it.
      assert.doesNotMatch(held.stdout, /Press Enter to close this window/);
    } else {
      assert.match(held.stdout, /Press Enter to close this window/);
      // It must wait for the key, not fall through: the summary is printed before
      // the prompt in every case, so the prompt has to be the last thing on screen.
      const promptAt = held.stdout.lastIndexOf('Press Enter to close this window');
      assert.ok(promptAt > held.stdout.lastIndexOf('Collect diagnostics finished'), 'the prompt comes after the summary');
      assert.equal(
        held.stdout.slice(promptAt).includes('Attach that folder'),
        false,
        'the prompt is the last thing the window shows',
      );
    }

    // No terminal: identical run, no pty. It must not print a prompt, and it must
    // not hang - a hang here would take the whole suite down.
    const piped = run(launcher, ['--scenario', 'diagnose', '--variant', 'prod'], { TMPDIR: root });
    assert.equal(piped.status, 0, `the no-terminal run failed:\n${piped.stdout}${piped.stderr}`);
    assert.doesNotMatch(piped.stdout + piped.stderr, /Press Enter to close this window/);
    assert.match(piped.stdout, /Collect diagnostics finished with exit code/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the launcher rejects a scenario it does not implement', { skip: !supported }, () => {
  const result = run(launcher, ['--scenario', 'reinstall']);

  assert.equal(result.status, 2);
  assert.match(result.stderr, /--scenario must be diagnose, fix, restart or stop/);
});

test('the stop list never contains the diagnostics process chain itself', { skip: !supported }, () => {
  // The diagnostics folder lives INSIDE the app bundle:
  // /Applications/CairnlyBeta.app/Contents/Resources/diagnostics. When a user
  // double-clicks cairnly_doctor_restart.command from there, every process in the
  // chain (.command -> .sh -> cairnly_doctor_run.sh -> cairnly-fix.sh) has
  // "/CairnlyBeta.app/" in its command line, so the app-name matcher used to match
  // the doctor's own shell, TERM it, and the run died as "zsh: terminated"
  // right after "attempt 1 of 5" - before a single Cairnly process was stopped.
  //
  // Reproduction: a probe whose own path carries the bundle path, so its
  // command line looks exactly like a double-clicked entry's. It runs the real
  // cairnlyf_target_pids against the dev variant and reports whether its own pid
  // is in the list. dev because the probe must not stop anything real - so the
  // probe directory is named "Cairnly Dev.app", the bundle name the dev matcher
  // looks for.
  const probeRoot = mkdtempSync(path.join(tmpdir(), 'cairnly-doctor-selfkill-'));
  const probeDir = path.join(probeRoot, 'Cairnly Dev.app', 'Contents', 'Resources', 'diagnostics');
  mkdirSync(probeDir, { recursive: true });
  const probeFile = path.join(probeDir, 'cairnly_doctor_restart.command');
  writeFileSync(probeFile, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `helper_dir="${commonDir}"`,
    `. "$helper_dir/cairnly-doctor.sh"`,
    `. "$helper_dir/cairnly-fix.sh" 2>/dev/null || true`,
    'CAIRNLYF_VARIANT=dev',
    'pids="$(cairnlyf_target_pids)"',
    'if printf "%s\\n" "$pids" | grep -qx "$$"; then',
    '  echo "SELF_IN_LIST"',
    'else',
    '  echo "SELF_EXCLUDED"',
    'fi',
  ].join('\n'));
  chmodSync(probeFile, 0o755);
  try {
    const result = spawnSync('/bin/bash', [probeFile], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
    assert.equal(result.status, 0, `probe failed:\n${result.stdout}${result.stderr}`);
    assert.equal(
      result.stdout.trim(),
      'SELF_EXCLUDED',
      'the diagnostics chain itself must never be a stop target',
    );
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
});

test('the stop entry runs the stop scenario through the launcher', { skip: !supported }, () => {
  const commandSource = readFileSync(path.join(macDir, 'cairnly_doctor_stop.command'), 'utf8');
  // .command is the double-clickable shim: it hands over to the .sh beside it.
  assert.match(commandSource, /cairnly_doctor_stop\.sh/);
});

test('the Linux relaunch finds the packaged command name, not a munged display name', { skip: !supported }, () => {
  // cairnlyf_launch relaunches the app on Linux by command name. The packaged
  // executable is the electron-builder package name - cairnly-desktop-client-beta
  // lives at /usr/bin and in the .desktop file - so guessing "cairnlybeta" from
  // the display name failed with "Cannot find a cairnlybeta launcher" on every
  // real Linux install, right after the stop loop had killed the working app.
  //
  // The probe is hermetic: a fake uname prints Linux so the branch runs on any
  // dev box, and a fake cairnly-desktop-client-beta on PATH records that it was
  // started. Nothing real is stopped - only cairnlyf_launch runs.
  const probeRoot = mkdtempSync(path.join(tmpdir(), 'cairnly-doctor-launch-'));
  const binDir = path.join(probeRoot, 'bin');
  mkdirSync(binDir, { recursive: true });
  const marker = path.join(probeRoot, 'started');
  writeFileSync(path.join(binDir, 'uname'), '#!/bin/sh\necho Linux\n');
  writeFileSync(
    path.join(binDir, 'cairnly-desktop-client-beta'),
    [`#!/bin/sh`, `echo started > "${marker}"`, `exit 0`].join('\n'),
  );
  chmodSync(path.join(binDir, 'uname'), 0o755);
  chmodSync(path.join(binDir, 'cairnly-desktop-client-beta'), 0o755);
  const probeFile = path.join(probeRoot, 'probe.sh');
  writeFileSync(probeFile, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `helper_dir="${commonDir}"`,
    `. "$helper_dir/cairnly-doctor.sh"`,
    // main() would run the real stop loop; only the launch helper is under
    // test, so the source guard in cairnly-fix.sh keeps its main() from running.
    `. "$helper_dir/cairnly-fix.sh"`,
    // cairnlyf_launch is a platform hook. The probe sources the Linux one directly
    // rather than going through cairnly_platform_init, so it runs the same code on
    // a mac CI box as on a Linux dev machine.
    `. "${linuxDir}/platform.sh"`,
    'CAIRNLYF_VARIANT=beta',
    'if cairnlyf_launch; then',
    // The launch hands the command off as a disowned background process, so
    // there is no job to wait on. Poll the marker the fake writes instead -
    // bounded, because a hung launch must not hang the suite.
    `  for i in 1 2 3 4 5 6 7 8 9 10; do`,
    `    [ -f "${marker}" ] && break`,
    '    sleep 0.2',
    '  done',
    '  echo "LAUNCH_OK"',
    'else',
    '  echo "LAUNCH_FAILED"',
    'fi',
  ].join('\n'));
  chmodSync(probeFile, 0o755);
  try {
    const result = spawnSync('/bin/bash', [probeFile], {
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
      // The fake bin dir first on PATH: its uname answers Linux, its
      // cairnly-desktop-client-beta is what command -v must find.
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` },
    });
    assert.equal(result.status, 0, `probe failed:\n${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /LAUNCH_OK/, 'cairnlyf_launch must find the packaged command');
    assert.equal(existsSync(marker), true, 'the packaged command must actually be started');
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
});

// Linux only: the probe reads session ids with `ps -o sid=`, which BSD ps lacks,
// and the hook's setsid does not exist on macOS.
test('the Linux relaunch detaches the app from the closing terminal', {
  skip: !supported || process.platform !== 'linux',
}, (t) => {

  // Behavioral probe, in a pty like a terminal window gives the script: a
  // python harness (stdlib only - openpty has no node equivalent without a
  // native dep) runs the probe script as the pty's session leader, the fake
  // app records pid+sid, then the harness drops the pty master - which is
  // exactly what closing the terminal window does - and reports whether the
  // fake survived and what session it landed in. Node asserts on its report.
  // The fake's SIGHUP insensitivity cannot stand in for the real Electron
  // (which reinstalls its own handlers after exec), so the sid difference is
  // the structural assertion: a different session cannot receive the
  // terminal's hangup, whatever the app's signal handling becomes.
  const probeRoot = mkdtempSync(path.join(tmpdir(), 'cairnly-doctor-detach-'));
  const binDir = path.join(probeRoot, 'bin');
  mkdirSync(binDir, { recursive: true });
  const idsFile = path.join(probeRoot, 'ids');
  writeFileSync(path.join(binDir, 'uname'), '#!/bin/sh\necho Linux\n');
  writeFileSync(
    path.join(binDir, 'cairnly-desktop-client-beta'),
    [
      '#!/bin/sh',
      // pid and session id of the fake, for the liveness and sid checks.
      `echo "\$\$ \$(ps -o sid= -p \$\$ | tr -d ' ')" >> "${idsFile}"`,
      // Stay alive like the real app: the check is whether the pty close kills it.
      'while :; do sleep 1; done',
    ].join('\n'),
  );
  chmodSync(path.join(binDir, 'uname'), 0o755);
  chmodSync(path.join(binDir, 'cairnly-desktop-client-beta'), 0o755);
  const probeFile = path.join(probeRoot, 'probe.sh');
  writeFileSync(probeFile, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `helper_dir="${commonDir}"`,
    `. "$helper_dir/cairnly-doctor.sh"`,
    `. "$helper_dir/cairnly-fix.sh"`,
    `. "${linuxDir}/platform.sh"`,
    'CAIRNLYF_VARIANT=beta',
    // The script shell's own sid, for the new-session assertion.
    `echo "shell \$(ps -o sid= -p \$\$ | tr -d ' ')" > "${idsFile}"`,
    'cairnlyf_launch',
    // Give the fake a moment to write its ids before the window "closes".
    'sleep 1',
  ].join('\n'));
  chmodSync(probeFile, 0o755);
  const harness = path.join(probeRoot, 'harness.py');
  writeFileSync(harness, [
    'import os, pty, signal, subprocess, sys, time',
    `ids = ${JSON.stringify(idsFile)}`,
    `probe = ${JSON.stringify(probeFile)}`,
    `bindir = ${JSON.stringify(binDir)}`,
    'env = dict(os.environ)',
    `env["PATH"] = bindir + ":" + env["PATH"]`,
    'master, slave = pty.openpty()',
    'p = subprocess.Popen(["/bin/bash", probe], stdin=slave, stdout=slave,',
    '                      stderr=slave, env=env, cwd=os.path.dirname(probe),',
    '                      preexec_fn=os.setsid, close_fds=True)',
    'os.close(slave)',
    'deadline = time.time() + 15',
    'while time.time() < deadline:',
    '    if os.path.exists(ids) and len(open(ids).read().strip().splitlines()) >= 2:',
    '        break',
    '    time.sleep(0.2)',
    'else:',
    '    print("FAKE_NEVER_STARTED")',
    '    sys.exit(0)',
    'os.close(master)  # the user closes the terminal window',
    'time.sleep(1)',
    'lines = open(ids).read().strip().splitlines()',
    'shell_sid = lines[0].split()[1]',
    'app_pid, app_sid = lines[1].split()[:2]',
    'try:',
    '    os.kill(int(app_pid), 0)',
    '    alive = 1',
    'except OSError:',
    '    alive = 0',
    'if alive:',
    '    os.kill(int(app_pid), signal.SIGKILL)',
    'print("SURVIVED" if alive else "DIED", shell_sid, app_sid)',
    'try:',
    '    p.wait(timeout=5)',
    'except Exception:',
    '    p.kill()',
  ].join('\n'));
  try {
    // Whichever python3 is on PATH: CI images install it under /usr/local.
    const result = spawnSync('python3', [harness], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
    if (result.error?.code === 'ENOENT') {
      t.skip('the pty harness needs python3 on PATH');
      return;
    }
    assert.equal(result.status, 0, `pty harness failed:\n${result.error ?? ''}${result.stdout}${result.stderr}`);
    const report = result.stdout.trim().split(/\s+/);
    assert.equal(report[0], 'SURVIVED', 'the relaunched app must survive the terminal window closing');
    const [, shellSid, appSid] = report;
    assert.notEqual(appSid, shellSid, 'the relaunched app must be in a new session');
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
});

test('the stop target list finds the Linux app processes the display-name rules miss', { skip: !supported }, () => {
  // On Linux the app runs as the package executable
  // (/opt/CairnlyBeta/cairnly-desktop-client-beta), whose basename shares nothing with
  // the display name CairnlyBeta. The app matcher knew only the display-name
  // forms, so the UI main process was never in the stop list: the stop entry
  // killed a few children that happened to carry --user-data-dir=...CairnlyBeta
  // and left the main app - and the runtime it owns - running. The probe
  // feeds the matcher the exact ps rows a real Linux install reports and
  // checks which pids come out.
  const probeRoot = mkdtempSync(path.join(tmpdir(), 'cairnly-doctor-apppids-'));
  const rows = [
    ' 900001 3370623 /opt/CairnlyBeta/cairnly-desktop-client-beta',
    ' 900002 900001 /opt/CairnlyBeta/cairnly-desktop-client-beta --type=zygote',
    ' 900003 900002 /opt/CairnlyBeta/cairnly-desktop-client-beta --type=renderer --user-data-dir=/home/x/.config/CairnlyBeta',
    '9000004 3370623 /opt/Cairnly/cairnly-desktop-client --type=renderer --user-data-dir=/home/x/.config/Cairnly',
    ' 900005 3370623 /home/x/.cairnly-beta/runtime/versions/1/pyapp/bin/python3 -m local_runtime serve',
    '9000006 3370623 /home/x/.cairnly/runtime/versions/1/pyapp/bin/python3 -m local_runtime serve',
  ];
  const probeFile = path.join(probeRoot, 'probe.sh');
  writeFileSync(probeFile, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `helper_dir="${commonDir}"`,
    '. "$helper_dir/cairnly-doctor.sh"',
    // GNU ps right-aligns the pid column, so a row whose pid is narrower than
    // the table's widest starts with spaces; the pid extraction must still read
    // the real pid (a leading space used to yield an empty pid and an empty
    // stop list while every process kept running).
    `rows="$(printf '%s\n' ${rows.map((r) => `'${r.replace(/'/g, `'\\''`)}'`).join(' ')})"`,
    'variant_app_pids beta "$rows"',
  ].join('\n'));
  chmodSync(probeFile, 0o755);
  try {
    const result = spawnSync('/bin/bash', [probeFile], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
    assert.equal(result.status, 0, `probe failed:\n${result.stdout}${result.stderr}`);
    const got = result.stdout.trim().split('\n').sort().join(',');
    assert.equal(got, '900001,900002,900003', 'the beta list must have the Linux main process and children, and no prod rows');
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
});

test('the stop loop escalates TERM to KILL for a process that ignores TERM', { skip: !supported }, async () => {
  // The runtime daemon handles SIGTERM by flipping uvicorn's should_exit and
  // then waiting for open connections and background tasks - with
  // timeout_graceful_shutdown unset that wait has no deadline, and the
  // desktop's permanent watch streams keep one connection open forever. A
  // single kill -TERM that succeeds as a syscall therefore proved nothing:
  // the stop loop counted the daemon as "stopped" while it kept running, and
  // every restart left the old runtime alive next to the new one.
  //
  // The probe spawns a trap-based TERM ignore (exactly what the runtime's
  // handler degenerates to when the graceful wait never ends), hands its pid
  // to the real stop helper, and the parent asserts the process is gone.
  const probeRoot = mkdtempSync(path.join(tmpdir(), 'cairnly-doctor-escalate-'));
  const probeFile = path.join(probeRoot, 'probe.sh');
  writeFileSync(probeFile, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `helper_dir="${commonDir}"`,
    `. "$helper_dir/cairnly-doctor.sh"`,
    '. "$helper_dir/cairnly-fix.sh"',
    // A process that traps TERM and stays alive, like the daemon waiting on a
    // graceful shutdown that never completes. It exits on KILL (the default
    // action) and removes its marker file on the way out, proving which
    // signal actually stopped it.
    `trap 'rm -f "${probeRoot}/immortal.marker"' EXIT`,
    `: > "${probeRoot}/immortal.marker"`,
    'immortal=$$',
    `echo "immortal $immortal" > "${probeRoot}/immortal.pid"`,
    'while :; do sleep 1; done &',
    'wait',
  ].join('\n'));
  chmodSync(probeFile, 0o755);
  const killerFile = path.join(probeRoot, 'killer.sh');
  writeFileSync(killerFile, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `helper_dir="${commonDir}"`,
    '. "$helper_dir/cairnly-doctor.sh"',
    '. "$helper_dir/cairnly-fix.sh"',
    `immortal="$(cut -d" " -f2 "${probeRoot}/immortal.pid")"`,
    'if cairnlyf_stop_pid "$immortal"; then',
    '  echo "STOP_OK"',
    'else',
    '  echo "STOP_FAILED"',
    'fi',
  ].join('\n'));
  chmodSync(killerFile, 0o755);
  // The finally block needs the pid even when the spawn or an early assert
  // fails, so it is declared before the try, not inside it.
  let immortalPid = 0;
  try {
    // Spawned, not spawnedSync: the probe never exits until something kills
    // it - that is the whole point - so waiting on it would hang the test.
    // unref lets the suite exit if the probes ever leak.
    const immortal = spawn('/bin/bash', [probeFile], { stdio: 'ignore', detached: true });
    immortal.unref();
    // Wait for the probe to publish its pid and arm the trap.
    let pidLine = '';
    for (let i = 0; i < 100 && !pidLine; i++) {
      try { pidLine = readFileSync(path.join(probeRoot, 'immortal.pid'), 'utf8').trim(); } catch { await sleepMs(100); }
    }
    assert.match(pidLine, /^immortal \d+$/, 'the TERM-immune probe must publish its pid');
    immortalPid = Number(pidLine.split(' ')[1]);
    // From the moment the pid exists the suite owns its cleanup: an assert
    // below, or an interrupted run, must not leave this probe idling on the
    // machine for good - the suite-exit hook SIGKILLs anything still listed.
    trackProbeProcess(immortalPid);
    await sleepMs(300);
    assert.equal(existsSync(path.join(probeRoot, 'immortal.marker')), true, 'the probe must be alive before the stop');

    const result = spawnSync('/bin/bash', [killerFile], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
    assert.equal(result.status, 0, `killer probe failed:\n${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /STOP_OK/, 'a TERM-immune process must still be stopped by escalation');
    // Reap the detached probe before checking liveness: until node collects it
    // the killed process is a zombie, and kill -0 still answers yes for those.
    // ref() first: an unref'd child keeps nothing alive, so node --test would
    // cancel this await (and every test after it) as soon as the loop drained.
    immortal.ref();
    await new Promise((resolve) => immortal.once('exit', resolve));
    assert.equal(
      processExists(immortalPid),
      false,
      'the TERM-immune process must actually be gone after cairnlyf_stop_pid',
    );
  } finally {
    // Belt and braces with the suite-exit hook: if the killer step never ran
    // (an earlier assert fired), the probe is still alive here. 0 means the
    // spawn itself never got far enough to publish a pid. By process group,
    // or the probe's background `while/sleep` child would outlive it.
    killProbeGroup(immortalPid);
    rmSync(probeRoot, { recursive: true, force: true });
  }
});

test('the folder explains every script it ships', { skip: !supported }, () => {
  const doc = readFileSync(path.join(commonDir, 'README.md'), 'utf8');
  const scriptDirs = [commonDir, macDir, linuxDir];
  const scriptFiles = (dir) =>
    readdirSync(dir).filter((file) => file.endsWith('.sh') || file.endsWith('.command'));

  // Adding a script without documenting it should fail here rather than quietly
  // leaving the next reader to work it out from the source.
  for (const file of scriptDirs.flatMap((dir) => scriptFiles(dir))) {
    assert.ok(doc.includes(file), `README.md should explain ${file}`);
  }
  // And the reverse: the doc must not describe files that are not here.
  for (const match of doc.matchAll(/`([a-z_]+\.(?:sh|command))`/g)) {
    assert.equal(
      scriptDirs.some((dir) => existsSync(path.join(dir, match[1]))),
      true,
      `${match[1]} is named but missing`,
    );
  }

  // This document ships too, but packaging frames it per variant rather than
  // copying it, so it is not in the copy list.
  assert.equal(POSIX_FILES.includes('README.md'), false);
});
