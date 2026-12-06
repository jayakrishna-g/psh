import { appendFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setupLogPathForRuntimeInstance, variant } from 'cairnly-runtime-bindings/node';
import { desktopClientVersion, requiredRuntimeVersion } from '../../config/version.js';

export type OnboardingLogLevel = 'debug' | 'info' | 'warn' | 'error';

const MAX_ONBOARDING_LOG_BYTES = 5 * 1024 * 1024;
let writeQueue: Promise<void> = Promise.resolve();

export function onboardingLogPath(): string {
  return setupLogPathForRuntimeInstance({
    clientName: 'desktop',
    clientVersion: desktopClientVersion(),
    requiredRuntimeVersion: requiredRuntimeVersion(),
    variant,
  });
}

async function rotateIfNeeded(path: string): Promise<void> {
  try {
    const info = await stat(path);
    if (info.size < MAX_ONBOARDING_LOG_BYTES) return;
  } catch {
    return;
  }

  const rotated = `${path}.1`;
  await rm(rotated, { force: true });
  await rename(path, rotated);
}

function normalizeForLog(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    if (seen.has(value)) return '[Circular]';
    seen.add(value);
    try {
      return {
        name: value.name,
        message: value.message,
        stack: value.stack,
        ...(normalizeForLog(Object.fromEntries(Object.entries(value)), seen) as Record<string, unknown>),
      };
    } finally {
      seen.delete(value);
    }
  }
  if (typeof value === 'function') {
    return `[Function ${value.name || 'anonymous'}]`;
  }
  if (typeof value !== 'object' || value === null) return value;
  if (seen.has(value)) return '[Circular]';

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => normalizeForLog(item, seen));
    }

    const normalized: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (typeof nested === 'undefined') continue;
      normalized[key] = normalizeForLog(nested, seen);
    }
    return normalized;
  } finally {
    seen.delete(value);
  }
}

export function writeOnboardingLog(
  level: OnboardingLogLevel,
  event: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  const timestamp = new Date().toISOString();
  const write = async (): Promise<void> => {
    try {
      const line = `${JSON.stringify({
        ts: timestamp,
        level,
        event,
        detail: normalizeForLog(detail),
      })}\n`;
      const path = onboardingLogPath();
      await mkdir(dirname(path), { recursive: true });
      await rotateIfNeeded(path);
      await appendFile(path, line, 'utf-8');
    } catch {
      // Onboarding logging is diagnostic only; setup must never fail because
      // the log file could not be written.
    }
  };
  writeQueue = writeQueue.then(write, write);
  return writeQueue;
}
