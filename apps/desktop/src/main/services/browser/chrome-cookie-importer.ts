/**
 * Import cookies from the user's Chrome/Chromium profile into the embedded
 * browser session, so sites the user is already signed into work without a
 * second login.
 *
 * The Cookies database is read with sql.js (WebAssembly SQLite) so there is one
 * code path on every OS — no reliance on a system `sqlite3` binary, which does
 * not exist on Windows. Per-value decryption is delegated to the platform
 * decryptor in `chrome-cookie-crypto.ts`.
 */

import { createRequire } from 'node:module';
import { copyFile, mkdir, mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Session } from 'electron';
import initSqlJs, { type SqlJsStatic } from 'sql.js';
import type { ChromeCookieImportResult } from '../../../shared/profile-types.js';
import {
  isAppBoundEncrypted,
  resolveChromeCookieDecryptor,
  type ChromeCookieDecryptor,
} from './chrome-cookie-crypto.js';
import { checkpointWal } from './chrome-cookie-wal.js';
import { CHAT_BROWSER_PARTITION } from '../../../shared/browser-surface-types.js';

export const BROWSER_PARTITION = CHAT_BROWSER_PARTITION;

const WINDOWS_EPOCH_OFFSET_SECONDS = 11_644_473_600;
const CHROME_COOKIE_QUERY = `
SELECT
  host_key,
  name,
  path,
  value,
  encrypted_value,
  expires_utc,
  is_secure,
  is_httponly,
  samesite,
  source_scheme
FROM cookies
ORDER BY host_key, path, name
`;

const require = createRequire(import.meta.url);

export type ChromeCookieRow = {
  hostKey: string;
  name: string;
  path: string;
  value: string;
  encryptedValue: Buffer;
  expiresUtc: number;
  isSecure: boolean;
  isHttpOnly: boolean;
  sameSite: number;
  sourceScheme: number;
};

type ElectronCookieDetails = Parameters<Session['cookies']['set']>[0];

type ChromeLocation = {
  /** The profile directory holding the Cookies DB. */
  profilePath: string;
  /** `<root>/Local State` — the Windows master key lives here. */
  localStatePath: string;
};

function fail(
  status: ChromeCookieImportResult['status'],
  error: string,
  profilePath?: string,
): ChromeCookieImportResult {
  return { ok: false, status, source: 'chrome', imported: 0, skipped: 0, failed: 0, ...(profilePath ? { profilePath } : {}), error };
}

export async function importChromeCookiesIntoSession(
  targetSession: Session,
): Promise<ChromeCookieImportResult> {
  const location = await resolveChromeLocation();
  if (!location) {
    return fail('not_found', 'Chrome profile was not found.');
  }

  const cookieDb = await resolveChromeCookieDatabase(location.profilePath);
  if (!cookieDb) {
    return fail('not_found', 'Chrome cookies database was not found.', location.profilePath);
  }

  let tempDir: string | null = null;
  try {
    const decryptor = await resolveChromeCookieDecryptor({
      localStatePath: location.localStatePath,
    });
    tempDir = await mkdtemp(join(tmpdir(), 'cairnly-chrome-cookies-'));
    const dbCopy = await copyChromeCookieDatabase(cookieDb, tempDir);
    const rows = await readChromeCookieRows(dbCopy);
    const nowSeconds = Math.floor(Date.now() / 1000);

    let imported = 0;
    let skipped = 0;
    let failed = 0;
    let appBound = 0;

    for (const row of rows) {
      if (row.encryptedValue.length > 0 && isAppBoundEncrypted(row.encryptedValue)) {
        appBound += 1;
      }
      const details = buildElectronCookieDetails(row, decryptor, nowSeconds);
      if (!details) {
        skipped += 1;
        continue;
      }
      try {
        await targetSession.cookies.set(details);
        imported += 1;
      } catch {
        failed += 1;
      }
    }

    // Nothing imported but the jar is App-Bound Encrypted (modern Windows
    // Chrome): report it honestly rather than as a generic failure.
    if (imported === 0 && appBound > 0) {
      return {
        ...fail(
          'unsupported',
          'This Chrome version uses App-Bound Encryption, which cannot be imported.',
          location.profilePath,
        ),
        skipped,
      };
    }

    return {
      ok: imported > 0 || failed === 0,
      status: failed > 0 && imported > 0 ? 'partial' : failed > 0 ? 'error' : 'success',
      source: 'chrome',
      imported,
      skipped,
      failed,
      profilePath: location.profilePath,
      ...(failed > 0 && imported === 0 ? { error: 'No Chrome cookies could be imported.' } : {}),
    };
  } catch (error) {
    return fail(
      'error',
      error instanceof Error ? error.message : String(error),
      location.profilePath,
    );
  } finally {
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export function buildElectronCookieDetails(
  row: ChromeCookieRow,
  decrypt: ChromeCookieDecryptor,
  nowSeconds = Math.floor(Date.now() / 1000),
): ElectronCookieDetails | null {
  const host = row.hostKey.trim();
  const urlHost = host.replace(/^\./, '');
  if (!urlHost || !row.name) return null;

  const expirationDate = chromeExpiresUtcToUnixSeconds(row.expiresUtc);
  if (expirationDate !== null && expirationDate <= nowSeconds) return null;

  const value = resolveCookieValue(row, decrypt);
  if (value === null) return null;

  const scheme = row.isSecure || row.sourceScheme === 2 ? 'https' : 'http';
  const details: ElectronCookieDetails = {
    url: `${scheme}://${urlHost}`,
    name: row.name,
    value,
    path: row.path.startsWith('/') ? row.path : '/',
    secure: row.isSecure,
    httpOnly: row.isHttpOnly,
  };

  if (host.startsWith('.')) {
    details.domain = host;
  }
  if (expirationDate !== null) {
    details.expirationDate = expirationDate;
  }
  const sameSite = chromeSameSiteToElectron(row.sameSite, row.isSecure);
  if (sameSite) {
    details.sameSite = sameSite;
  }
  return details;
}

function resolveCookieValue(row: ChromeCookieRow, decrypt: ChromeCookieDecryptor): string | null {
  if (row.value) return row.value;
  if (row.encryptedValue.length === 0) return '';
  return decrypt(row.encryptedValue, row.hostKey);
}

function chromeExpiresUtcToUnixSeconds(expiresUtc: number): number | null {
  if (!Number.isFinite(expiresUtc) || expiresUtc <= 0) return null;
  return Math.floor(expiresUtc / 1_000_000 - WINDOWS_EPOCH_OFFSET_SECONDS);
}

function chromeSameSiteToElectron(
  sameSite: number,
  isSecure: boolean,
): ElectronCookieDetails['sameSite'] | null {
  if (sameSite === 1) return 'lax';
  if (sameSite === 2) return 'strict';
  if (sameSite === 0 && isSecure) return 'no_restriction';
  return null;
}

// ── Chrome profile discovery (per-OS roots) ─────────────────────────────────

function chromeUserDataRoots(): string[] {
  if (process.platform === 'darwin') {
    return [join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome')];
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA;
    return local ? [join(local, 'Google', 'Chrome', 'User Data')] : [];
  }
  // Linux and other Unixes: Chrome then Chromium.
  const config = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return [
    join(config, 'google-chrome'),
    join(config, 'chromium'),
  ];
}

async function resolveChromeLocation(): Promise<ChromeLocation | null> {
  for (const root of chromeUserDataRoots()) {
    if (!(await exists(root))) continue;
    const localStatePath = join(root, 'Local State');
    const profileName = (await readLastUsedProfileName(localStatePath)) ?? 'Default';
    const candidateProfiles = dedupe([join(root, profileName), join(root, 'Default')]);
    for (const profilePath of candidateProfiles) {
      if (await exists(profilePath)) {
        return { profilePath, localStatePath };
      }
    }
  }
  return null;
}

async function readLastUsedProfileName(localStatePath: string): Promise<string | null> {
  try {
    const raw = await readFile(localStatePath, 'utf8');
    const parsed = JSON.parse(raw) as { profile?: { last_used?: unknown } };
    const profileName = parsed.profile?.last_used;
    return typeof profileName === 'string'
      && profileName
      && !profileName.includes('/')
      && !profileName.includes('\\')
      ? profileName
      : null;
  } catch {
    return null;
  }
}

async function resolveChromeCookieDatabase(profilePath: string): Promise<string | null> {
  const candidates = [
    join(profilePath, 'Network', 'Cookies'),
    join(profilePath, 'Cookies'),
  ];
  for (const candidate of candidates) {
    if (await exists(candidate)) return candidate;
  }
  return null;
}

async function copyChromeCookieDatabase(sourceDb: string, tempDir: string): Promise<string> {
  const targetDb = join(tempDir, 'Cookies');
  await mkdir(dirname(targetDb), { recursive: true });
  await snapshotConsistent(sourceDb, targetDb);
  return targetDb;
}

/**
 * Copy the main DB and its `-wal` as a matched pair.
 *
 * A running Chrome checkpoints on its own schedule: if it does so between our
 * two copies, the main file jumps to a new generation while the WAL is
 * truncated, and overlaying the mismatched log produces rows whose pages don't
 * agree — cookies that then fail to decrypt. Guard against it by copying the
 * WAL, then the DB, then re-reading the WAL's signature (size + salts); if the
 * WAL moved under us, retry. A best-effort snapshot is returned if it never
 * settles (import degrades gracefully to whatever is consistent).
 */
async function snapshotConsistent(sourceDb: string, targetDb: string, attempts = 4): Promise<void> {
  const walSource = `${sourceDb}-wal`;
  const walTarget = `${targetDb}-wal`;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const before = await walSignature(walSource);
    await copyWithRetry(sourceDb, targetDb);
    await copyOptional(walSource, walTarget);
    const after = await walSignature(walSource);
    if (before === after) return; // main and WAL are from the same generation
    if (attempt < attempts - 1) await delay(80);
  }
}

/** Size + salts of the WAL, or 'none' when absent — identifies its generation. */
async function walSignature(walPath: string): Promise<string> {
  try {
    const fh = await open(walPath, 'r');
    try {
      const header = Buffer.alloc(24);
      const { bytesRead } = await fh.read(header, 0, 24, 0);
      const size = (await fh.stat()).size;
      if (bytesRead < 24) return `partial:${size}`;
      // Bytes 16..24 are the WAL salt values, which change on every reset.
      return `${size}:${header.readUInt32BE(16)}:${header.readUInt32BE(20)}`;
    } finally {
      await fh.close();
    }
  } catch {
    return 'none';
  }
}

async function copyWithRetry(source: string, target: string, attempts = 5): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await copyFile(source, target);
      return;
    } catch (error) {
      if (attempt === attempts - 1) throw error;
      await delay(60);
    }
  }
}

async function copyOptional(source: string, target: string): Promise<void> {
  await copyFile(source, target).catch(() => {});
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── sql.js (WebAssembly SQLite) reader ──────────────────────────────────────

let sqlJsPromise: Promise<SqlJsStatic> | null = null;

function loadSqlJs(): Promise<SqlJsStatic> {
  if (!sqlJsPromise) {
    // Pass the wasm bytes directly so sql.js never tries to fetch/locate the
    // file — which would break inside the packaged asar.
    sqlJsPromise = (async () => {
      const wasmPath = join(dirname(require.resolve('sql.js')), 'sql-wasm.wasm');
      const wasmFile = await readFile(wasmPath);
      // sql.js wants a plain ArrayBuffer; slice to this Buffer's own window
      // (Node pools Buffers, so `.buffer` alone may span unrelated bytes).
      const wasmBinary = wasmFile.buffer.slice(
        wasmFile.byteOffset,
        wasmFile.byteOffset + wasmFile.byteLength,
      );
      return initSqlJs({ wasmBinary });
    })().catch((error) => {
      sqlJsPromise = null;
      throw error;
    });
  }
  return sqlJsPromise;
}

async function readChromeCookieRows(dbPath: string): Promise<ChromeCookieRow[]> {
  const SQL = await loadSqlJs();
  // sql.js has no WAL support, so replay the log into the page image ourselves;
  // otherwise a running Chrome's most recent cookies would be missed.
  const mainDb = await readFile(dbPath);
  const wal = await readFile(`${dbPath}-wal`).catch(() => null);
  const db = new SQL.Database(checkpointWal(mainDb, wal));
  try {
    const result = db.exec(CHROME_COOKIE_QUERY);
    if (result.length === 0) return [];
    return result[0].values.map(toChromeCookieRow);
  } finally {
    db.close();
  }
}

function toChromeCookieRow(values: Array<unknown>): ChromeCookieRow {
  const [
    hostKey,
    name,
    path,
    value,
    encryptedValue,
    expiresUtc,
    isSecure,
    isHttpOnly,
    sameSite,
    sourceScheme,
  ] = values;
  return {
    hostKey: asString(hostKey),
    name: asString(name),
    path: asString(path) || '/',
    value: asString(value),
    encryptedValue: asBuffer(encryptedValue),
    expiresUtc: asNumber(expiresUtc),
    isSecure: asNumber(isSecure) === 1,
    isHttpOnly: asNumber(isHttpOnly) === 1,
    sameSite: asNumber(sameSite, -1),
    sourceScheme: asNumber(sourceScheme),
  };
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function asBuffer(value: unknown): Buffer {
  if (value instanceof Uint8Array) return Buffer.from(value);
  return Buffer.alloc(0);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function dedupe(values: string[]): string[] {
  return Array.from(new Set(values));
}
