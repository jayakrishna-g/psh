import assert from 'node:assert/strict';
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import test from 'node:test';

import {
  buildElectronCookieDetails,
  type ChromeCookieRow,
} from '../src/main/services/browser/chrome-cookie-importer.ts';
import {
  isAppBoundEncrypted,
  makeCbcDecryptor,
  makeGcmDecryptor,
  resolveChromeCookieDecryptor,
} from '../src/main/services/browser/chrome-cookie-crypto.ts';
import { isChromeCookieImportSupported } from '../src/shared/profile-types.ts';

const WINDOWS_EPOCH_OFFSET_SECONDS = 11_644_473_600;

function encryptMacChromeCookieValue(
  value: string,
  hostKey: string,
  safeStoragePassword: string,
  includeHostHash = true,
): Buffer {
  const key = pbkdf2Sync(safeStoragePassword, 'saltysalt', 1003, 16, 'sha1');
  const iv = Buffer.alloc(16, ' ');
  const cipher = createCipheriv('aes-128-cbc', key, iv);
  const payload = includeHostHash
    ? Buffer.concat([createHash('sha256').update(hostKey).digest(), Buffer.from(value, 'utf8')])
    : Buffer.from(value, 'utf8');
  return Buffer.concat([Buffer.from('v10'), cipher.update(payload), cipher.final()]);
}

// Windows v10: "v10" | nonce(12) | ciphertext | tag(16), AES-256-GCM.
function encryptWindowsChromeCookieValue(value: string, hostKey: string, masterKey: Buffer): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', masterKey, nonce);
  const payload = Buffer.concat([
    createHash('sha256').update(hostKey).digest(),
    Buffer.from(value, 'utf8'),
  ]);
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  return Buffer.concat([Buffer.from('v10'), nonce, ciphertext, cipher.getAuthTag()]);
}

function chromeExpiresUtcFromUnixSeconds(seconds: number): number {
  return (seconds + WINDOWS_EPOCH_OFFSET_SECONDS) * 1_000_000;
}

function cookieRow(patch: Partial<ChromeCookieRow> = {}): ChromeCookieRow {
  return {
    hostKey: '.example.com',
    name: 'session',
    path: '/',
    value: 'plain-value',
    encryptedValue: Buffer.alloc(0),
    expiresUtc: chromeExpiresUtcFromUnixSeconds(4_102_444_800),
    isSecure: true,
    isHttpOnly: true,
    sameSite: 1,
    sourceScheme: 2,
    ...patch,
  };
}

const macDecryptor = await makeCbcDecryptor(['safe-password'], 1003);

test('macOS Chrome cookie decryption strips the host-hash prefix', async () => {
  const encrypted = encryptMacChromeCookieValue('secret-cookie', '.example.com', 'safe-password');
  assert.equal(macDecryptor(encrypted, '.example.com'), 'secret-cookie');
});

test('macOS decryptor falls back across candidate passwords', async () => {
  const decrypt = await makeCbcDecryptor(['wrong-one', 'peanuts'], 1);
  const encrypted = encryptMacChromeCookieValue('linux-cookie', '.example.com', 'peanuts');
  // "peanuts" uses a single PBKDF2 iteration (the Linux/fallback path).
  const linuxStyle = (() => {
    const key = pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
    const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
    const payload = Buffer.concat([
      createHash('sha256').update('.example.com').digest(),
      Buffer.from('linux-cookie', 'utf8'),
    ]);
    return Buffer.concat([Buffer.from('v10'), cipher.update(payload), cipher.final()]);
  })();
  assert.equal(decrypt(linuxStyle, '.example.com'), 'linux-cookie');
  void encrypted;
});

test('Windows AES-256-GCM cookie decryption strips the host-hash prefix', () => {
  const masterKey = randomBytes(32);
  const encrypted = encryptWindowsChromeCookieValue('win-cookie', '.example.com', masterKey);
  const decrypt = makeGcmDecryptor(masterKey);
  assert.equal(decrypt(encrypted, '.example.com'), 'win-cookie');
});

test('App-Bound Encrypted (v20) values are declined, never decrypted', () => {
  const v20 = Buffer.concat([Buffer.from('v20'), randomBytes(40)]);
  assert.equal(isAppBoundEncrypted(v20), true);
  assert.equal(makeGcmDecryptor(randomBytes(32))(v20, '.example.com'), null);
  assert.equal(macDecryptor(v20, '.example.com'), null);
});

test('Electron cookie details preserve domain cookies and skip expired cookies', () => {
  assert.deepEqual(buildElectronCookieDetails(cookieRow(), macDecryptor, 1_700_000_000), {
    url: 'https://example.com',
    domain: '.example.com',
    name: 'session',
    value: 'plain-value',
    path: '/',
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
    expirationDate: 4_102_444_800,
  });

  assert.equal(
    buildElectronCookieDetails(
      cookieRow({ expiresUtc: chromeExpiresUtcFromUnixSeconds(1_600_000_000) }),
      macDecryptor,
      1_700_000_000,
    ),
    null,
  );
});

test('Electron cookie details decrypt encrypted Chrome values', () => {
  const encrypted = encryptMacChromeCookieValue('encrypted-value', '.example.com', 'safe-password');
  assert.equal(
    buildElectronCookieDetails(
      cookieRow({ value: '', encryptedValue: encrypted }),
      macDecryptor,
    )?.value,
    'encrypted-value',
  );
});

// ── Per-OS decryptor dispatch ───────────────────────────────────────────────
//
// `resolveChromeCookieDecryptor` picks the scheme for the running OS. These run
// on whatever platform CI uses, so they cover the branches that do not need
// that OS's key store: the Linux fallback (no libsecret entry) and Windows
// degradation when the master key cannot be recovered. The happy path on
// Windows needs DPAPI and on macOS the Keychain, so those stay covered by the
// direct `makeGcmDecryptor` / `makeCbcDecryptor` tests above.

test('Linux falls back to the well-known password when no keyring entry exists', async () => {
  // Chromium's documented fallback: "peanuts", a single PBKDF2 iteration. A
  // Linux box with no Secret Service (or no Chrome entry in it) encrypts with
  // this, so import must still work there.
  const decrypt = await resolveChromeCookieDecryptor({ platform: 'linux' });
  const key = pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  const payload = Buffer.concat([
    createHash('sha256').update('.example.com').digest(),
    Buffer.from('linux-cookie', 'utf8'),
  ]);
  const encrypted = Buffer.concat([Buffer.from('v10'), cipher.update(payload), cipher.final()]);

  assert.equal(decrypt(encrypted, '.example.com'), 'linux-cookie');
});

test('Windows without a recoverable master key declines rather than throwing', async () => {
  // No `Local State` path means no key, and a user whose key cannot be
  // unprotected must get "no cookies imported" — never a crashed import.
  const decrypt = await resolveChromeCookieDecryptor({ platform: 'win32' });
  const encrypted = encryptWindowsChromeCookieValue('x', '.example.com', randomBytes(32));

  assert.equal(decrypt(encrypted, '.example.com'), null);
});

test('an unrecognised platform declines rather than throwing', async () => {
  const decrypt = await resolveChromeCookieDecryptor({ platform: 'freebsd' as NodeJS.Platform });

  assert.equal(decrypt(Buffer.from('v10-whatever'), '.example.com'), null);
});

test('cookie import is only offered where it can actually work', () => {
  assert.equal(isChromeCookieImportSupported('darwin'), true);
  assert.equal(isChromeCookieImportSupported('linux'), true);
  // Windows Chrome is App-Bound Encrypted, so the import would return nothing
  // for virtually every user — the UI hides it and the IPC refuses it.
  assert.equal(isChromeCookieImportSupported('win32'), false);
  assert.equal(isChromeCookieImportSupported('freebsd'), false);
});
