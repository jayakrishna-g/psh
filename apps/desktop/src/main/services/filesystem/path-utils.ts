import { homedir } from 'node:os';
import path from 'node:path';

const DEFAULT_SKIP_DIRECTORIES = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'build',
  '.next',
  '.turbo',
  '.cache',
  '.venv',
  '__pycache__',
]);

export function expandLocalPath(input: string | undefined): string {
  const value = input?.trim() || '~';
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2));
  return value;
}

export function normalizeLocalPath(input: string | undefined): string {
  return path.resolve(expandLocalPath(input));
}

export function toPosixPath(input: string): string {
  return input.split(path.sep).join('/');
}

export function normalizeRelativePath(input: string): string {
  return input.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

export function isInsideOrEqual(root: string, target: string): boolean {
  const normalizedRoot = path.resolve(root);
  const normalizedTarget = path.resolve(target);
  const relative = path.relative(normalizedRoot, normalizedTarget);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function resolveWithinRoot(root: string, requestedPath?: string): string {
  const value = requestedPath?.trim();
  const target = !value || value === '.'
    ? root
    : path.isAbsolute(value) || value.startsWith('~')
      ? normalizeLocalPath(value)
      : path.resolve(root, value);

  if (!isInsideOrEqual(root, target)) {
    throw new Error(`Path is outside the workspace root: ${requestedPath}`);
  }
  return target;
}

export function localPublicPath(root: string | null, target: string): string {
  if (!root) return target;
  const relative = path.relative(root, target);
  if (!relative) return '';
  return toPosixPath(relative);
}

export function isHiddenPath(value: string): boolean {
  return normalizeRelativePath(value).split('/').some((segment) => segment.startsWith('.'));
}

export function shouldSkipDirectory(name: string, includeHidden: boolean): boolean {
  if (!includeHidden && name.startsWith('.')) return true;
  return DEFAULT_SKIP_DIRECTORIES.has(name);
}

export function sortFileEntries<T extends { kind: 'file' | 'directory'; name: string }>(entries: T[]): T[] {
  return [...entries].sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
}
