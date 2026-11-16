import fs from 'node:fs';
import path from 'node:path';

import { runtimeHomePaths } from '../runtime/runtime-paths';

/**
 * Finding `ssh` for node-pty on Windows.
 *
 * node-pty does not resolve executables the way Windows does. Its
 * `PtyStartProcess` takes the file name and, when the path is relative, calls
 * `path_util::get_shell_path`, which walks `Path` and tests
 * `PathCombineW(dir, name)` — **the literal name, with no extension added**
 * (`node_modules/node-pty/src/win/path_util.cc`). `ssh.exe` therefore never
 * matches `ssh`, `get_shell_path` returns an empty string, and
 * `PtyStartProcess` throws `File not found: ` — with nothing after the colon,
 * because the path it failed to find is the empty string it just computed.
 *
 * That is the whole of "SSH exited with code -1" on Windows. No password
 * prompt, no OpenSSH error, no output at all: OpenSSH was never started. The
 * same host connects immediately from PowerShell, which applies PATHEXT, and
 * the local Windows terminal works because it asks for `powershell.exe` —
 * spelled with the extension.
 *
 * POSIX never hits this. `execvp` searches for `ssh` and `/usr/bin/ssh` is
 * genuinely called `ssh`, so macOS and Linux resolve it on the first try.
 *
 * An **absolute** path skips all of that: `PathIsRelativeW` is false, so
 * node-pty uses what it is given. Resolving here rather than appending `.exe`
 * also sidesteps a second bug in the same function — it splits `Path` on `;`
 * in a loop that never pushes the segment after the final separator, so the
 * last directory on `Path` is never searched.
 */

/**
 * The OpenSSH this app installed for itself.
 *
 * Windows only ships OpenSSH from 10 1803, it is an optional feature that can
 * be absent or removed, and Server images routinely lack it — so on plenty of
 * user machines there is no `ssh.exe` to find at all, and the resolver above
 * would hand node-pty a name that resolves to nothing.
 *
 * Nothing new has to be downloaded to fix that. The pinned `git` prereq is
 * dugite-native, which on Windows is Git for Windows and carries a complete
 * OpenSSH at `usr/bin/ssh.exe` (verified against the pinned
 * dugite-native-v2.53.0 windows-x64 archive: ssh, ssh-add, ssh-agent,
 * ssh-keysign). Mirroring uploads those archives byte-for-byte, so every
 * Windows install already has this on disk.
 *
 * It must be used **where it was unpacked**. `usr/bin/ssh.exe` is an MSYS2
 * binary that loads `msys-2.0.dll` and a dozen siblings from its own
 * directory; hardlinking it into the toolchain's `lib/` aggregator — which is
 * what every other managed command does — would produce an `ssh.exe` that
 * cannot start. Hence a path into `versions/`, not a `lib/` link.
 *
 * Versions are globbed rather than read from the toolchain inventory: the
 * inventory read is async and this resolver is called on a synchronous spawn
 * path, and a directory listing of one small folder costs nothing. Newest
 * last-modified wins, so a version bump is picked up without a code change.
 */
export function bundledSshCandidates(
  platform: string = process.platform,
  versionsDir: string = safeVersionsDir(),
  listVersions: (dir: string) => string[] = (dir) => {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  },
  mtimeOf: (candidate: string) => number = (candidate) => {
    try {
      return fs.statSync(candidate).mtimeMs;
    } catch {
      return 0;
    }
  },
): string[] {
  if (platform !== 'win32' || !versionsDir) return [];
  const gitVersions = path.win32.join(versionsDir, 'git');
  return listVersions(gitVersions)
    .map((version) => path.win32.join(gitVersions, version, 'usr', 'bin', 'ssh.exe'))
    .sort((a, b) => mtimeOf(b) - mtimeOf(a));
}

function safeVersionsDir(): string {
  try {
    return runtimeHomePaths().versionsDir;
  } catch {
    // Path resolution touches the variant config and the user's home; a
    // failure here must cost the bundled candidate, never the whole lookup.
    return '';
  }
}

/** The directories to look in, in the order Windows itself would prefer. */
export function sshExecutableCandidates(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  bundled: string[] = bundledSshCandidates(platform),
): string[] {
  if (platform !== 'win32') return ['ssh'];

  // `path.win32`, not `path`: this builds Windows paths, and on a Linux build
  // host (which is where CI runs these tests) plain `path.join` would produce
  // `C:\Windows\System32\OpenSSH/ssh.exe` and never match anything.
  const join = path.win32.join;
  const candidates: string[] = [];
  // The user's own PATH first: someone who installed Git for Windows or a
  // newer OpenSSH and put it ahead of the system copy meant that.
  for (const dir of (env.Path ?? env.PATH ?? '').split(';')) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (trimmed) candidates.push(join(trimmed, 'ssh.exe'));
  }

  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  // Where Windows 10 1803+ ships OpenSSH. Named explicitly because it is a
  // *subdirectory* of System32 — CreateProcess's implicit system-directory
  // search would not find it even if node-pty used one.
  candidates.push(join(root, 'System32', 'OpenSSH', 'ssh.exe'));
  // A 32-bit process sees System32 redirected to SysWOW64; Sysnative is the
  // way back to the real one.
  candidates.push(join(root, 'Sysnative', 'OpenSSH', 'ssh.exe'));
  // Ours next: version-pinned and guaranteed present, so it is the one to fall
  // back on before a third-party install we neither chose nor can vouch for.
  candidates.push(...bundled);
  for (const programFiles of [env.ProgramFiles, env['ProgramFiles(x86)']]) {
    if (programFiles) candidates.push(join(programFiles, 'Git', 'usr', 'bin', 'ssh.exe'));
  }
  return candidates;
}

/**
 * An absolute path to `ssh`, or the best name we can offer if none is found.
 *
 * The fallback is `ssh.exe` rather than `ssh`: if the scan missed the real
 * one, the spelling with the extension is at least the string node-pty's
 * literal search can match.
 */
export function resolveSshExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  exists: (candidate: string) => boolean = (candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  },
  bundled: string[] = bundledSshCandidates(platform),
): string {
  if (platform !== 'win32') return 'ssh';
  for (const candidate of sshExecutableCandidates(env, platform, bundled)) {
    if (exists(candidate)) return candidate;
  }
  return 'ssh.exe';
}
