import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import JSZip from 'jszip';
import type { CodexPetAnimation, CodexPetAsset, CodexPetFrame, CodexPetSummary } from '../../shared/codex-pet-types.js';

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_ATLAS_BYTES = 20 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;
const MAX_PETS = 256;
const importedId = /^[0-9a-f]{20}$/;

function safeEntryName(value: string): boolean {
  return value.length > 0 && value.length <= 120 && value.trim().length > 0
    && value !== '.' && value !== '..' && !/[\\/<>:"|?*\u0000-\u001f\u007f]/.test(value);
}

export type CodexPetPaths = { installed: string; imported: string; legacy?: string };
export type CodexPetManifest = { id: string; displayName: string; version: 1 | 2; spritesheetPath: string;
  frame?: CodexPetFrame; animations?: Record<string, CodexPetAnimation> };

function frameFor(manifest: CodexPetManifest): CodexPetFrame {
  return manifest.frame ?? { width: 192, height: 208, columns: 8, rows: manifest.version === 2 ? 11 : 9 };
}

export function codexPetPaths(userData: string): CodexPetPaths {
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  return {
    installed: join(codexHome, 'pets'),
    legacy: join(codexHome, 'avatars'),
    imported: join(userData, 'pets'),
  };
}

export function parseCodexPetManifest(raw: unknown, folderName: string): CodexPetManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !safeEntryName(folderName)) {
    throw new Error('Invalid Codex pet manifest');
  }
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === 'string' && value.id.trim() ? value.id.trim() : folderName;
  const displayName = typeof value.displayName === 'string' && value.displayName.trim() ? value.displayName
    : typeof value.name === 'string' && value.name.trim() ? value.name : id;
  const version = value.spriteVersionNumber === undefined ? 1 : value.spriteVersionNumber;
  const spritesheetPath = value.spritesheetPath === undefined ? 'spritesheet.webp' : value.spritesheetPath;
  const safeSpritePath = typeof spritesheetPath === 'string' && spritesheetPath.length <= 512
    && spritesheetPath.split('/').length <= 16
    && spritesheetPath.split('/').every(safeEntryName);
  if (!safeEntryName(id) || typeof displayName !== 'string' || !displayName.trim() || displayName.length > 120
    || (version !== 1 && version !== 2) || !safeSpritePath
    || !/\.(webp|png)$/i.test(spritesheetPath as string)) {
    throw new Error('Invalid Codex pet manifest');
  }
  let frame: CodexPetFrame | undefined;
  if (value.frame !== undefined) {
    if (!value.frame || typeof value.frame !== 'object' || Array.isArray(value.frame)) throw new Error('Invalid Codex pet frame grid');
    const candidate = value.frame as Record<string, unknown>;
    if (!(['width', 'height', 'columns', 'rows'] as const).every((key) =>
      Number.isSafeInteger(candidate[key]) && (candidate[key] as number) > 0)) throw new Error('Invalid Codex pet frame grid');
    frame = candidate as CodexPetFrame;
    if (frame.columns * frame.rows > 256 || frame.width * frame.columns > 8192
      || frame.height * frame.rows > 8192) throw new Error('Invalid Codex pet frame grid');
  }
  let animations: Record<string, CodexPetAnimation> | undefined;
  if (value.animations !== undefined) {
    if (!value.animations || typeof value.animations !== 'object' || Array.isArray(value.animations)
      || Object.keys(value.animations).length > 64) throw new Error('Invalid Codex pet animations');
    const grid = frameFor({ id, displayName, version, spritesheetPath, frame });
    const frameCount = grid.columns * grid.rows;
    animations = {};
    for (const [name, spec] of Object.entries(value.animations as Record<string, unknown>)) {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(name) || !spec || typeof spec !== 'object' || Array.isArray(spec)) {
        throw new Error('Invalid Codex pet animation');
      }
      const item = spec as Record<string, unknown>;
      if (!Array.isArray(item.frames) || !item.frames.length || item.frames.length > 256
        || !item.frames.every((index) => Number.isSafeInteger(index) && index >= 0 && index < frameCount)
        || (item.fps !== undefined && (typeof item.fps !== 'number' || !Number.isFinite(item.fps) || item.fps <= 0 || item.fps > 60))
        || (item.loop !== undefined && typeof item.loop !== 'boolean')) throw new Error('Invalid Codex pet animation');
      animations[name] = { frames: item.frames, fps: item.fps as number ?? 8, loop: item.loop as boolean ?? true };
    }
  }
  return { id, displayName: displayName.trim(), version, spritesheetPath,
    ...(frame ? { frame } : {}), ...(animations ? { animations } : {}) };
}

function atlasInfo(bytes: Uint8Array): { width: number; height: number; mimeType: CodexPetAsset['mimeType'] } {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.length >= 24 && data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    && data.toString('ascii', 12, 16) === 'IHDR') {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), mimeType: 'image/png' };
  }
  if (data.length >= 30 && data.toString('ascii', 0, 4) === 'RIFF'
    && data.toString('ascii', 8, 12) === 'WEBP') {
    const kind = data.toString('ascii', 12, 16);
    if (kind === 'VP8X') return { width: data.readUIntLE(24, 3) + 1,
      height: data.readUIntLE(27, 3) + 1, mimeType: 'image/webp' };
    if (kind === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
      return { width: 1 + (((data[22] & 0x3f) << 8) | data[21]),
        height: 1 + (((data[24] & 0x0f) << 10) | (data[23] << 2) | ((data[22] & 0xc0) >> 6)),
        mimeType: 'image/webp' };
    }
    if (kind === 'VP8 ' && data.length >= 30 && data[23] === 0x9d && data[24] === 0x01 && data[25] === 0x2a) {
      return { width: data.readUInt16LE(26) & 0x3fff, height: data.readUInt16LE(28) & 0x3fff,
        mimeType: 'image/webp' };
    }
  }
  throw new Error('Unsupported Codex pet sprite sheet');
}

function validateAtlas(bytes: Uint8Array, manifest: CodexPetManifest): CodexPetAsset['mimeType'] {
  if (!bytes.length || bytes.length > MAX_ATLAS_BYTES) throw new Error('Codex pet sprite sheet is too large');
  const { width, height, mimeType } = atlasInfo(bytes);
  const frame = frameFor(manifest);
  if (width !== frame.width * frame.columns || height !== frame.height * frame.rows) {
    throw new Error('Codex pet sprite sheet dimensions do not match its frame grid');
  }
  if (!manifest.spritesheetPath.toLowerCase().endsWith(mimeType === 'image/png' ? '.png' : '.webp')) {
    throw new Error('Codex pet sprite sheet format does not match its filename');
  }
  return mimeType;
}

async function regularFile(path: string, limit: number): Promise<Buffer> {
  const info = await lstat(path);
  if (!info.isFile() || info.size > limit) throw new Error('Invalid Codex pet file');
  const bytes = await readFile(path);
  if (bytes.length > limit) throw new Error('Invalid Codex pet file');
  return bytes;
}

async function readFolder(folder: string, fallbackId: string, manifestFile = 'pet.json', headerOnly = false): Promise<{ manifest: CodexPetManifest; raw: Buffer; bytes: Buffer; mimeType: CodexPetAsset['mimeType'] }> {
  if (!(await lstat(folder)).isDirectory()) throw new Error('Invalid Codex pet directory');
  const raw = await regularFile(join(folder, manifestFile), MAX_MANIFEST_BYTES);
  const manifest = parseCodexPetManifest(JSON.parse(raw.toString('utf8')), fallbackId);
  const parts = manifest.spritesheetPath.split('/');
  let parent = folder;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    if (!(await lstat(parent)).isDirectory()) throw new Error('Invalid Codex pet asset directory');
  }
  const sheetPath = join(folder, manifest.spritesheetPath);
  let bytes: Buffer;
  if (headerOnly) {
    const info = await lstat(sheetPath);
    if (!info.isFile() || !info.size || info.size > MAX_ATLAS_BYTES) throw new Error('Invalid Codex pet sprite sheet');
    const file = await open(sheetPath, 'r');
    try {
      bytes = Buffer.alloc(Math.min(info.size, 64));
      const result = await file.read(bytes, 0, bytes.length, 0);
      bytes = bytes.subarray(0, result.bytesRead);
    } finally { await file.close(); }
  } else bytes = await regularFile(sheetPath, MAX_ATLAS_BYTES);
  return { manifest, raw, bytes, mimeType: validateAtlas(bytes, manifest) };
}

function resolveKey(paths: CodexPetPaths, key: string): { folder: string; id: string } {
  const match = /^(installed|imported|avatar):(.+)$/.exec(key);
  if (!match) throw new Error('Unknown Codex pet');
  let name: string;
  try { name = decodeURIComponent(match[2]); } catch { throw new Error('Unknown Codex pet'); }
  if (encodeURIComponent(name) !== match[2] || !safeEntryName(name)
    || (match[1] === 'imported' && !importedId.test(name))) throw new Error('Unknown Codex pet');
  const root = match[1] === 'installed' ? paths.installed : match[1] === 'avatar' ? paths.legacy : paths.imported;
  if (!root) throw new Error('Unknown Codex pet');
  return { folder: join(root, name), id: name };
}

export async function listCodexPets(paths: CodexPetPaths): Promise<CodexPetSummary[]> {
  const result: CodexPetSummary[] = [];
  const roots = [['installed', paths.installed], ['imported', paths.imported],
    ...(paths.legacy ? [['avatar', paths.legacy]] : [])] as const;
  for (const [source, root] of roots) {
    let names: string[];
    try { names = await readdir(root); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const name of names.slice(0, MAX_PETS)) {
      if (!safeEntryName(name) || (source === 'imported' && !importedId.test(name))) continue;
      try {
        const { manifest } = await readFolder(join(root, name), name,
          source === 'avatar' ? 'avatar.json' : 'pet.json', true);
        result.push({ key: `${source}:${encodeURIComponent(name)}`, displayName: manifest.displayName, version: manifest.version });
      } catch { /* A broken/partially installed package must not hide the other pets. */ }
    }
  }
  return result.sort((a, b) => a.displayName.localeCompare(b.displayName) || a.key.localeCompare(b.key));
}

export async function loadCodexPetAsset(paths: CodexPetPaths, key: string): Promise<CodexPetAsset> {
  const { folder, id } = resolveKey(paths, key);
  const { manifest, bytes, mimeType } = await readFolder(folder, id, key.startsWith('avatar:') ? 'avatar.json' : 'pet.json');
  return { key, displayName: manifest.displayName, version: manifest.version, mimeType, bytes,
    frame: frameFor(manifest), animations: manifest.animations ?? {} };
}

async function saveImported(paths: CodexPetPaths, raw: Buffer, bytes: Buffer, fallbackId: string): Promise<CodexPetSummary> {
  const manifest = parseCodexPetManifest(JSON.parse(raw.toString('utf8')), fallbackId);
  validateAtlas(bytes, manifest);
  const id = createHash('sha256').update(raw).update(bytes).digest('hex').slice(0, 20);
  const key = `imported:${id}`;
  const target = join(paths.imported, id);
  await mkdir(paths.imported, { recursive: true });
  try { await readFolder(target, id); return { key, displayName: manifest.displayName, version: manifest.version }; }
  catch { /* New import, or an incomplete prior import. Never overwrite it. */ }
  const temp = await mkdtemp(join(paths.imported, '.incoming-'));
  try {
    await mkdir(dirname(join(temp, manifest.spritesheetPath)), { recursive: true });
    await writeFile(join(temp, manifest.spritesheetPath), bytes, { flag: 'wx' });
    await writeFile(join(temp, 'pet.json'), raw, { flag: 'wx' });
    await rename(temp, target);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
  return { key, displayName: manifest.displayName, version: manifest.version };
}

export async function importCodexPetFolder(paths: CodexPetPaths, folder: string): Promise<CodexPetSummary> {
  let packageContent;
  try { packageContent = await readFolder(folder, basename(folder)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    packageContent = await readFolder(folder, basename(folder), 'avatar.json');
  }
  const { raw, bytes } = packageContent;
  return saveImported(paths, raw, bytes, basename(folder));
}

export async function importCodexPetZip(paths: CodexPetPaths, archive: string): Promise<CodexPetSummary> {
  const info = await stat(archive);
  if (!info.isFile() || info.size > MAX_ARCHIVE_BYTES) throw new Error('Codex pet archive is too large');
  const zip = await JSZip.loadAsync(await regularFile(archive, MAX_ARCHIVE_BYTES), { checkCRC32: false });
  const entries = Object.values(zip.files);
  if (entries.length > MAX_PETS || entries.some((entry) => {
    const name = entry.unsafeOriginalName ?? entry.name;
    return name.startsWith('/') || name.includes('\\') || name.split('/').includes('..');
  })) throw new Error('Unsafe Codex pet archive');
  const manifests = entries.filter((entry) => !entry.dir && /(^|\/)(pet|avatar)\.json$/.test(entry.name));
  if (manifests.length !== 1) throw new Error('Expected one pet.json or avatar.json in Codex pet archive');
  const entry = manifests[0];
  const prefix = entry.name.slice(0, -basename(entry.name).length);
  if (prefix.split('/').filter(Boolean).length > 1) throw new Error('Unexpected Codex pet archive layout');
  const raw = await boundedZipEntry(entry, MAX_MANIFEST_BYTES);
  const manifest = parseCodexPetManifest(JSON.parse(raw.toString('utf8')), prefix.split('/')[0] || 'imported-pet');
  const sheet = zip.file(`${prefix}${manifest.spritesheetPath}`);
  if (!sheet) throw new Error('Missing Codex pet sprite sheet');
  const bytes = await boundedZipEntry(sheet, MAX_ATLAS_BYTES);
  return saveImported(paths, raw, bytes, manifest.id);
}

async function boundedZipEntry(entry: JSZip.JSZipObject, limit: number): Promise<Buffer> {
  const reportedSize = (entry as JSZip.JSZipObject & { _data?: { uncompressedSize?: number } })._data?.uncompressedSize;
  if (typeof reportedSize !== 'number' || reportedSize > limit) throw new Error('Codex pet archive entry is too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of new Readable({ read() {} }).wrap(entry.nodeStream('nodebuffer'))) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > limit) throw new Error('Codex pet archive entry is too large');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size);
}
