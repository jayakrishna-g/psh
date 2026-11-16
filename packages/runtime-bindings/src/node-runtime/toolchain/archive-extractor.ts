import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import extractZip from 'extract-zip';
import * as tar from 'tar';

export type ToolchainArchiveType = 'tar.gz' | 'tar.xz' | 'zip';

export type ExtractToolchainArchiveOptions = {
  archivePath: string;
  destDir: string;
  archiveType: ToolchainArchiveType;
  stripComponents?: number;
  signal?: AbortSignal;
};

export async function extractToolchainArchive(options: ExtractToolchainArchiveOptions): Promise<void> {
  const stripComponents = options.stripComponents ?? 0;
  await mkdir(options.destDir, { recursive: true });

  if (options.archiveType === 'tar.gz') {
    await tar.x({
      file: options.archivePath,
      cwd: options.destDir,
      gzip: true,
      strip: stripComponents,
      preserveOwner: false,
      noMtime: true,
      strict: true,
    });
    return;
  }

  if (options.archiveType === 'zip') {
    if (stripComponents === 0) {
      await extractZip(options.archivePath, { dir: options.destDir });
      return;
    }
    const staging = `${options.destDir}.zip-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    await rm(staging, { recursive: true, force: true });
    await mkdir(staging, { recursive: true });
    try {
      await extractZip(options.archivePath, { dir: staging });
      await copyEntriesWithStrip(staging, options.destDir, stripComponents);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    return;
  }

  await extractTarXz(options.archivePath, options.destDir, stripComponents, options.signal);
}

export function inferToolchainArchiveType(urlOrPath: string): ToolchainArchiveType {
  const lower = urlOrPath.toLowerCase();
  if (lower.endsWith('.zip')) return 'zip';
  if (lower.endsWith('.tar.xz') || lower.endsWith('.txz')) return 'tar.xz';
  return 'tar.gz';
}

async function copyEntriesWithStrip(sourceRoot: string, destDir: string, stripComponents: number): Promise<void> {
  async function walk(dir: string, relParts: string[]): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const source = join(dir, entry.name);
      const nextParts = [...relParts, entry.name];
      const stripped = nextParts.slice(stripComponents);
      if (stripped.length > 0) {
        const target = join(destDir, ...stripped);
        if (entry.isDirectory()) {
          await mkdir(target, { recursive: true });
        } else {
          await mkdir(dirname(target), { recursive: true });
          await cp(source, target, { recursive: entry.isDirectory(), force: true });
        }
      }
      if (entry.isDirectory()) {
        await walk(source, nextParts);
      }
    }
  }
  await walk(sourceRoot, []);
}

async function extractTarXz(
  archivePath: string,
  destDir: string,
  stripComponents: number,
  signal?: AbortSignal,
): Promise<void> {
  const name = existsSync(archivePath) ? basename(archivePath) : archivePath;
  try {
    await spawnOk('tar', ['-xJf', archivePath, '-C', destDir, `--strip-components=${stripComponents}`], signal);
    return;
  } catch (tarErr) {
    const tarPath = `${archivePath}.${process.pid}-${Math.random().toString(16).slice(2)}.tar`;
    try {
      await decompressXzToFile(archivePath, tarPath, signal);
      await tar.x({ file: tarPath, cwd: destDir, strip: stripComponents, preserveOwner: false, noMtime: true });
      return;
    } catch (xzErr) {
      throw new Error(
        `tar.xz extraction failed for ${name}: the system needs tar with xz support `
        + `or the xz utility installed (tar: ${errText(tarErr)}; xz: ${errText(xzErr)})`,
      );
    } finally {
      await rm(tarPath, { force: true }).catch(() => undefined);
    }
  }
}

function spawnOk(command: string, args: string[], signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore', signal });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`))));
  });
}

function decompressXzToFile(archivePath: string, outPath: string, signal?: AbortSignal): Promise<void> {
  const fd = openSync(outPath, 'w');
  return new Promise<void>((resolve, reject) => {
    const child = spawn('xz', ['-dc', archivePath], { stdio: ['ignore', fd, 'ignore'], signal });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`xz exited with ${code}`))));
  }).finally(() => closeSync(fd));
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
