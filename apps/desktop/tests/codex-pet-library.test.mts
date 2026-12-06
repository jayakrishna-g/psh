import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import {
  importCodexPetZip,
  importCodexPetFolder,
  listCodexPets,
  loadCodexPetAsset,
  parseCodexPetManifest,
} from '../src/main/app/codex-pets.ts';

function atlas(version: 1 | 2, dimensions?: { width: number; height: number }): Buffer {
  // Minimal WebP VP8X header sufficient to assert atlas dimensions.
  const bytes = Buffer.alloc(30);
  bytes.write('RIFF', 0);
  bytes.writeUInt32LE(22, 4);
  bytes.write('WEBPVP8X', 8);
  bytes.writeUInt32LE(10, 16);
  const width = (dimensions?.width ?? 1536) - 1;
  const height = (dimensions?.height ?? (version === 2 ? 2288 : 1872)) - 1;
  bytes.writeUIntLE(width, 24, 3);
  bytes.writeUIntLE(height, 27, 3);
  return bytes;
}

test('Codex manifests accept v1 and v2 package conventions but reject unsafe paths', () => {
  assert.deepEqual(parseCodexPetManifest({ name: 'Gallery pet' }, 'gallery'), {
    id: 'gallery', displayName: 'Gallery pet', version: 1, spritesheetPath: 'spritesheet.webp',
  });
  assert.equal(parseCodexPetManifest({ id: 'no-name' }, 'folder').displayName, 'no-name');
  assert.deepEqual(parseCodexPetManifest({ id: 'blue', displayName: 'Blue', spriteVersionNumber: 2,
    spritesheetPath: 'atlas.png' }, 'blue'), {
    id: 'blue', displayName: 'Blue', version: 2, spritesheetPath: 'atlas.png',
  });
  assert.equal(parseCodexPetManifest({ displayName: 'Nested', spritesheetPath: 'assets/atlas.webp' }, 'nested').spritesheetPath,
    'assets/atlas.webp');
  assert.throws(() => parseCodexPetManifest({ spritesheetPath: '../secret.webp' }, 'bad'));
  assert.throws(() => parseCodexPetManifest({ spriteVersionNumber: 3 }, 'bad'));
});

test('installed Codex pets are discovered from packages and invalid ones are skipped', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-codex-pets-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }); });
  const installed = join(root, 'codex', 'pets');
  const imported = join(root, 'cairnly', 'pets');
  await mkdir(join(installed, 'blue'), { recursive: true });
  await writeFile(join(installed, 'blue', 'pet.json'), JSON.stringify({ id: 'blue', displayName: 'Blue', spriteVersionNumber: 2 }));
  await writeFile(join(installed, 'blue', 'spritesheet.webp'), atlas(2));
  await mkdir(join(installed, 'broken'));
  await writeFile(join(installed, 'broken', 'pet.json'), JSON.stringify({ id: 'broken', spriteVersionNumber: 2 }));
  await writeFile(join(installed, 'broken', 'spritesheet.webp'), atlas(1));
  const pets = await listCodexPets({ installed, imported });
  assert.deepEqual(pets.map((pet) => [pet.key, pet.displayName, pet.version]), [['installed:blue', 'Blue', 2]]);
  const asset = await loadCodexPetAsset({ installed, imported }, 'installed:blue');
  assert.equal(asset.mimeType, 'image/webp');
  assert.deepEqual(Buffer.from(asset.bytes), atlas(2));
  await assert.rejects(loadCodexPetAsset({ installed, imported }, 'installed:../../secret'));
});

test('legacy Codex avatar packages are discovered without copying their files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-codex-pets-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }); });
  const paths = { installed: join(root, 'codex', 'pets'), legacy: join(root, 'codex', 'avatars'),
    imported: join(root, 'cairnly', 'pets') };
  const folder = join(paths.legacy, 'classic');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'avatar.json'), JSON.stringify({ displayName: 'Classic' }));
  await writeFile(join(folder, 'spritesheet.webp'), atlas(1));
  assert.deepEqual((await listCodexPets(paths)).map(({ key }) => key), ['avatar:classic']);
  assert.deepEqual(Buffer.from((await loadCodexPetAsset(paths, 'avatar:classic')).bytes), atlas(1));
});

test('installed package names are not limited to ASCII gallery slugs', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-codex-pets-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }); });
  const paths = { installed: join(root, 'codex', 'pets'), imported: join(root, 'cairnly', 'pets') };
  const folder = join(paths.installed, 'かわいい pet');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'pet.json'), JSON.stringify({ id: 'かわいい', displayName: 'かわいい' }));
  await writeFile(join(folder, 'spritesheet.webp'), atlas(1));
  const key = `installed:${encodeURIComponent('かわいい pet')}`;
  assert.deepEqual((await listCodexPets(paths)).map((pet) => pet.key), [key]);
  assert.deepEqual(Buffer.from((await loadCodexPetAsset(paths, key)).bytes), atlas(1));
});

test('custom Codex frame grid and animation indices travel with the loaded asset', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-codex-pets-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }); });
  const paths = { installed: join(root, 'codex', 'pets'), imported: join(root, 'cairnly', 'pets') };
  const folder = join(paths.installed, 'custom');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'pet.json'), JSON.stringify({ displayName: 'Custom',
    frame: { width: 96, height: 104, columns: 8, rows: 9 },
    animations: { idle: { frames: [0, 2], fps: 2 }, running: { frames: [56, 57], fps: 4 } },
  }));
  await writeFile(join(folder, 'spritesheet.webp'), atlas(1, { width: 768, height: 936 }));
  const asset = await loadCodexPetAsset(paths, 'installed:custom');
  assert.deepEqual(asset.frame, { width: 96, height: 104, columns: 8, rows: 9 });
  assert.deepEqual(asset.animations?.idle, { frames: [0, 2], fps: 2, loop: true });
  assert.deepEqual(asset.animations?.running, { frames: [56, 57], fps: 4, loop: true });
});

test('ZIP import accepts a gallery package without trusting archive paths or extra files', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-codex-pets-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }); });
  const paths = { installed: join(root, 'codex', 'pets'), imported: join(root, 'cairnly', 'pets') };
  const zip = new JSZip();
  zip.file('some-gallery/preview.webp', 'ignored');
  zip.file('some-gallery/pet.json', JSON.stringify({ id: 'blue', displayName: 'Blue', spriteVersionNumber: 2 }));
  zip.file('some-gallery/spritesheet.webp', atlas(2));
  const archive = join(root, 'download.zip');
  await writeFile(archive, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  const imported = await importCodexPetZip(paths, archive);
  assert.equal(imported.key.startsWith('imported:'), true);
  assert.equal(imported.displayName, 'Blue');
  assert.deepEqual((await listCodexPets(paths)).map((pet) => pet.key), [imported.key]);
  assert.deepEqual(Buffer.from((await loadCodexPetAsset(paths, imported.key)).bytes), atlas(2));
  assert.equal((await readFile(join(paths.imported, imported.key.slice('imported:'.length), 'pet.json'), 'utf8')).includes('Blue'), true);
});

test('extracted package import is independent of the gallery origin', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-codex-pets-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }); });
  const folder = join(root, 'any-gallery-pet');
  const paths = { installed: join(root, 'codex', 'pets'), imported: join(root, 'cairnly', 'pets') };
  await mkdir(join(folder, 'assets'), { recursive: true });
  await writeFile(join(folder, 'pet.json'), JSON.stringify({ id: 'blue', displayName: 'Blue', spriteVersionNumber: 2,
    spritesheetPath: 'assets/atlas.webp' }));
  await writeFile(join(folder, 'assets', 'atlas.webp'), atlas(2));
  const imported = await importCodexPetFolder(paths, folder);
  assert.equal(imported.displayName, 'Blue');
  assert.deepEqual((await listCodexPets(paths)).map(({ key }) => key), [imported.key]);
  assert.deepEqual(Buffer.from((await loadCodexPetAsset(paths, imported.key)).bytes), atlas(2));
});

test('ZIP import refuses path traversal and does not write outside the pet library', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cairnly-codex-pets-'));
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(root, { recursive: true, force: true }); });
  const paths = { installed: join(root, 'codex', 'pets'), imported: join(root, 'cairnly', 'pets') };
  const zip = new JSZip();
  zip.file('pet.json', JSON.stringify({ id: 'blue', displayName: 'Blue' }));
  zip.file('spritesheet.webp', atlas(1));
  zip.file('extras/../secrets.txt', 'ignored');
  const archive = join(root, 'unsafe.zip');
  await writeFile(archive, await zip.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(importCodexPetZip(paths, archive), /Unsafe Codex pet archive/);
});
