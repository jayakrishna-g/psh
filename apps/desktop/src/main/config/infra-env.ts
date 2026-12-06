// Intentional sync boundary: this side-effect module must populate process.env
// before Electron main evaluates modules that snapshot service URLs.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const LOADED_MARKER = '__CAIRNLY_INFRA_ENV_LOADED__';

function parseEnvValue(raw: string): string {
  const value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function applyEnvFile(file: string): void {
  const content = readFileSync(file, 'utf8');
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const assignment = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
    const equalsAt = assignment.indexOf('=');
    if (equalsAt <= 0) continue;

    const key = assignment.slice(0, equalsAt).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (process.env[key] !== undefined) continue;

    process.env[key] = parseEnvValue(assignment.slice(equalsAt + 1));
  }
}

function candidateFiles(): string[] {
  const candidates = new Set<string>();
  if (process.env.CAIRNLY_INFRA_ENV) candidates.add(resolve(process.env.CAIRNLY_INFRA_ENV));

  const starts = [process.cwd(), dirname(fileURLToPath(import.meta.url))];
  for (const start of starts) {
    let current = resolve(start);
    const root = parse(current).root;
    while (true) {
      candidates.add(join(current, 'infra.env'));
      if (current === root) break;
      current = dirname(current);
    }
  }

  return [...candidates];
}

export function loadInfraEnv(): string | null {
  if (Object.prototype.hasOwnProperty.call(process.env, LOADED_MARKER)) {
    return process.env[LOADED_MARKER] || null;
  }

  for (const file of candidateFiles()) {
    if (!existsSync(file)) continue;
    applyEnvFile(file);
    process.env[LOADED_MARKER] = file;
    return file;
  }

  process.env[LOADED_MARKER] = '';
  return null;
}

loadInfraEnv();
