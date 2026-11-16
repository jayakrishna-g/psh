/**
 * Cross-platform decryption of Chrome/Chromium cookie values.
 *
 * Every serious OSS extractor (HackBrowserData, rookie, browser_cookie3)
 * converges on the same scheme, which is just Chromium's own `os_crypt`:
 *
 *   - macOS: Safe Storage password from the Keychain, PBKDF2(1003, "saltysalt",
 *     sha1) -> AES-128-CBC, IV = 16 spaces.
 *   - Linux: Safe Storage password from the Secret Service (libsecret), else the
 *     hardcoded "peanuts", PBKDF2(1, "saltysalt") -> AES-128-CBC.
 *   - Windows: 32-byte key from `Local State` -> `os_crypt.encrypted_key`,
 *     DPAPI-decrypted -> AES-256-GCM.
 *
 * Cookie blobs carry a 3-byte version tag: `v10`/`v11` are the schemes above;
 * `v20` is Windows App-Bound Encryption, which cannot be decrypted without
 * either administrator rights (COM elevation) or process-injection into Chrome
 * itself — neither of which a signed, notarized app can ship. We detect `v20`
 * and decline it (see `isAppBoundEncrypted`) rather than pretend.
 *
 * Recent Chrome also prepends sha256(host_key) to the plaintext as a domain
 * binding; `stripHostHash` removes it when present.
 */

import { execFile } from 'node:child_process';
import { createDecipheriv, createHash, pbkdf2, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const pbkdf2Async = promisify(pbkdf2);

const CHROME_SALT = 'saltysalt';
const CBC_IV = Buffer.alloc(16, ' ');
// Chrome derives a 128-bit key on every platform (16 bytes) for the CBC path;
// the Windows GCM key is the raw 256-bit DPAPI output.
const CBC_KEY_LENGTH = 16;
const FALLBACK_PASSWORDS = ['peanuts', ''];
const MAC_KEY_ITERATIONS = 1003;
const LINUX_KEY_ITERATIONS = 1;

/** Turns one encrypted cookie blob into plaintext, or null if it can't. */
export type ChromeCookieDecryptor = (encryptedValue: Buffer, hostKey: string) => string | null;

export function cookieVersionTag(encryptedValue: Buffer): string | null {
  if (encryptedValue.length < 3) return null;
  return encryptedValue.subarray(0, 3).toString('latin1');
}

/** Windows App-Bound Encryption — undecryptable in an unelevated app. */
export function isAppBoundEncrypted(encryptedValue: Buffer): boolean {
  return cookieVersionTag(encryptedValue) === 'v20';
}

function stripHostHash(plain: Buffer, hostKey: string): Buffer {
  if (!hostKey) return plain;
  const hash = createHash('sha256').update(hostKey).digest();
  if (plain.length < hash.length) return plain;
  const prefix = plain.subarray(0, hash.length);
  return timingSafeEqual(prefix, hash) ? plain.subarray(hash.length) : plain;
}

function cbcDecrypt(key: Buffer, encryptedValue: Buffer, hostKey: string): string | null {
  try {
    const decipher = createDecipheriv('aes-128-cbc', key, CBC_IV);
    const plain = Buffer.concat([
      decipher.update(encryptedValue.subarray(3)),
      decipher.final(),
    ]);
    return stripHostHash(plain, hostKey).toString('utf8');
  } catch {
    return null;
  }
}

function gcmDecrypt(key: Buffer, encryptedValue: Buffer, hostKey: string): string | null {
  // v10 (3) | nonce (12) | ciphertext | tag (16)
  if (encryptedValue.length < 3 + 12 + 16) return null;
  try {
    const nonce = encryptedValue.subarray(3, 15);
    const tag = encryptedValue.subarray(encryptedValue.length - 16);
    const ciphertext = encryptedValue.subarray(15, encryptedValue.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return stripHostHash(plain, hostKey).toString('utf8');
  } catch {
    return null;
  }
}

// Key derivation is the one costly step here, and it runs in the main process —
// where anything synchronous freezes every window. It is cheap enough to be
// tempting (~1ms for the three candidate keys), but main stays strictly
// non-blocking, so derive off-thread and keep the per-cookie decrypt sync.
function deriveCbcKey(password: string, iterations: number): Promise<Buffer> {
  return pbkdf2Async(password, CHROME_SALT, iterations, CBC_KEY_LENGTH, 'sha1');
}

/**
 * A CBC decryptor over several candidate keys (the real Safe Storage password
 * plus the "peanuts"/empty fallbacks). A wrong AES-CBC key almost always throws
 * on the PKCS padding check, so we try each key and remember the one that
 * worked — a profile has thousands of cookies and they all share a key.
 */
export async function makeCbcDecryptor(
  passwords: string[],
  iterations: number,
): Promise<ChromeCookieDecryptor> {
  const keys = await Promise.all(
    dedupe(passwords).map((password) => deriveCbcKey(password, iterations)),
  );
  let preferred = 0;
  return (encryptedValue, hostKey) => {
    if (isAppBoundEncrypted(encryptedValue)) return null;
    for (let attempt = 0; attempt < keys.length; attempt += 1) {
      const index = (preferred + attempt) % keys.length;
      const result = cbcDecrypt(keys[index], encryptedValue, hostKey);
      if (result !== null) {
        preferred = index;
        return result;
      }
    }
    return null;
  };
}

export function makeGcmDecryptor(masterKey: Buffer): ChromeCookieDecryptor {
  return (encryptedValue, hostKey) => {
    if (isAppBoundEncrypted(encryptedValue)) return null;
    return gcmDecrypt(masterKey, encryptedValue, hostKey);
  };
}

/** A decryptor that never succeeds — used when no key material is available. */
const NULL_DECRYPTOR: ChromeCookieDecryptor = () => null;

export type ResolveDecryptorOptions = {
  platform?: NodeJS.Platform;
  /** `<chrome-root>/Local State` — required to recover the Windows master key. */
  localStatePath?: string;
};

/**
 * Resolve a decryptor for the current OS. Never throws: a missing Keychain
 * entry, an absent Secret Service, or an unreadable Windows key all degrade to
 * the fallback passwords or a null decryptor, so a bad environment yields "no
 * cookies imported" rather than a failed import.
 */
export async function resolveChromeCookieDecryptor(
  options: ResolveDecryptorOptions = {},
): Promise<ChromeCookieDecryptor> {
  const platform = options.platform ?? process.platform;

  if (platform === 'darwin') {
    const keychainPassword = await readMacSafeStoragePassword().catch(() => null);
    return await makeCbcDecryptor(
      [...(keychainPassword ? [keychainPassword] : []), ...FALLBACK_PASSWORDS],
      MAC_KEY_ITERATIONS,
    );
  }

  if (platform === 'linux') {
    const secretPasswords = await readLinuxSafeStoragePasswords().catch(() => []);
    return await makeCbcDecryptor([...secretPasswords, ...FALLBACK_PASSWORDS], LINUX_KEY_ITERATIONS);
  }

  if (platform === 'win32') {
    const masterKey = options.localStatePath
      ? await readWindowsMasterKey(options.localStatePath).catch(() => null)
      : null;
    return masterKey ? makeGcmDecryptor(masterKey) : NULL_DECRYPTOR;
  }

  return NULL_DECRYPTOR;
}

const MAC_KEYCHAIN_ATTEMPTS = [
  ['find-generic-password', '-w', '-s', 'Chrome Safe Storage'],
  ['find-generic-password', '-w', '-s', 'Chrome Safe Storage', '-a', 'Chrome'],
];

async function readMacSafeStoragePassword(): Promise<string> {
  let lastError: unknown = null;
  for (const args of MAC_KEYCHAIN_ATTEMPTS) {
    try {
      const { stdout } = await execFileAsync('/usr/bin/security', args, {
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      });
      const password = stdout.trim();
      if (password) return password;
    } catch (error) {
      lastError = error;
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError ?? 'unknown');
  throw new Error(`Unable to read Chrome Safe Storage from Keychain: ${message}`);
}

// libsecret exposes Chromium's Safe Storage password under a couple of
// application labels depending on the build. `secret-tool` ships with
// libsecret; we try each label and keep whatever we find.
const LINUX_SECRET_LOOKUPS = [
  ['lookup', 'application', 'chrome'],
  ['lookup', 'application', 'chromium'],
  ['lookup', 'application', 'Chrome'],
];

async function readLinuxSafeStoragePasswords(): Promise<string[]> {
  const found: string[] = [];
  for (const args of LINUX_SECRET_LOOKUPS) {
    try {
      const { stdout } = await execFileAsync('secret-tool', args, {
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
      });
      const password = stdout.replace(/\n$/, '');
      if (password) found.push(password);
    } catch {
      // secret-tool absent, or no entry for this label — try the next.
    }
  }
  return found;
}

async function readWindowsMasterKey(localStatePath: string): Promise<Buffer | null> {
  const raw = await readFile(localStatePath, 'utf8');
  const parsed = JSON.parse(raw) as { os_crypt?: { encrypted_key?: unknown } };
  const encoded = parsed.os_crypt?.encrypted_key;
  if (typeof encoded !== 'string' || !encoded) return null;

  const blob = Buffer.from(encoded, 'base64');
  // Chrome prefixes the DPAPI blob with the ASCII tag "DPAPI".
  const dpapiBlob = blob.subarray(0, 5).toString('latin1') === 'DPAPI'
    ? blob.subarray(5)
    : blob;
  return dpapiUnprotect(dpapiBlob);
}

/**
 * DPAPI CryptUnprotectData via PowerShell rather than a native `win-dpapi`
 * addon: no per-platform native build, and the classic key path is legacy
 * anyway (modern Chrome is App-Bound). Base64 in, base64 out — no binary on the
 * command line.
 */
async function dpapiUnprotect(blob: Buffer): Promise<Buffer | null> {
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    `$in = [Convert]::FromBase64String("${blob.toString('base64')}")`,
    '$out = [System.Security.Cryptography.ProtectedData]::Unprotect($in, $null, "CurrentUser")',
    '[Convert]::ToBase64String($out)',
  ].join('; ');
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 30_000, maxBuffer: 1024 * 1024 },
    );
    const decoded = Buffer.from(stdout.trim(), 'base64');
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function dedupe(values: string[]): string[] {
  return Array.from(new Set(values));
}
