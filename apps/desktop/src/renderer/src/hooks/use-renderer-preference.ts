import * as React from 'react';

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

type RendererPreferenceOptions<T> = {
  key: string;
  version?: number;
  fallback: T;
  validate: (value: unknown) => value is T;
  storage?: StorageLike;
};

type StoredPreference<T> = {
  version: number;
  value: T;
};

function getDefaultStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

function readRendererPreference<T>({
  key,
  version = 1,
  fallback,
  validate,
  storage = getDefaultStorage() ?? undefined,
}: RendererPreferenceOptions<T>): T {
  if (!storage) return fallback;
  try {
    const raw = storage.getItem(key);
    if (raw == null) return fallback;

    try {
      const parsed = JSON.parse(raw) as Partial<StoredPreference<unknown>>;
      if (parsed && parsed.version === version && validate(parsed.value)) {
        return parsed.value;
      }
    } catch {
      if (validate(raw)) return raw;
    }
  } catch {
    return fallback;
  }
  return fallback;
}

function writeRendererPreference<T>({
  key,
  version = 1,
  fallback,
  validate,
  storage = getDefaultStorage() ?? undefined,
}: RendererPreferenceOptions<T>, value: T): void {
  if (!storage) return;
  try {
    if (!validate(value)) {
      storage.removeItem(key);
      return;
    }
    storage.setItem(key, JSON.stringify({ version, value } satisfies StoredPreference<T>));
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      /* ignore */
    }
  }
}

function useRendererPreference<T>(options: RendererPreferenceOptions<T>) {
  const optionsRef = React.useRef(options);
  React.useLayoutEffect(() => {
    optionsRef.current = options;
  });

  const [value, setValue] = React.useState<T>(() => readRendererPreference(options));

  const setPreference = React.useCallback((next: T | ((current: T) => T)) => {
    setValue((current) => {
      const resolved = typeof next === 'function' ? (next as (current: T) => T)(current) : next;
      writeRendererPreference(optionsRef.current, resolved);
      return resolved;
    });
  }, []);

  return [value, setPreference] as const;
}

export { readRendererPreference, useRendererPreference, writeRendererPreference };
export type { RendererPreferenceOptions, StorageLike };
