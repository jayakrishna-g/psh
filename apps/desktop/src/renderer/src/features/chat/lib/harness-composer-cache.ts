import type { HarnessCommand, HarnessOption } from 'cairnly-runtime-bindings/types';

/**
 * What each external agent last offered the composer (its settings and its
 * slash commands), kept across chats and restarts. Asking an agent can start
 * it, so the composer draws these at once and asks again in the background.
 */
const STORAGE_KEY = 'cairnly:composer:harness-controls:v1';

type Remembered = { options?: HarnessOption[]; commands?: HarnessCommand[] };

function readAll(): Record<string, Remembered> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function remember(harnessId: string, update: Remembered): void {
  try {
    const all = readAll();
    all[harnessId] = { ...all[harnessId], ...update };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch { /* storage unavailable: the composer just waits for the agent */ }
}

/** The chat's own picks laid over the settings remembered from another chat. */
export function withPicks(
  options: HarnessOption[],
  picks: Record<string, string | boolean>,
): HarnessOption[] {
  return options.map((option) => {
    const pick = picks[option.id];
    if (pick === undefined) return option;
    const valid = option.type === 'boolean'
      ? typeof pick === 'boolean'
      : option.choices.some((choice) => choice.value === pick);
    return valid ? { ...option, current_value: pick } : option;
  });
}

export function rememberedHarnessOptions(
  harnessId: string,
  picks: Record<string, string | boolean>,
): HarnessOption[] | undefined {
  const options = readAll()[harnessId]?.options;
  return Array.isArray(options) && options.length ? withPicks(options, picks) : undefined;
}

export function rememberHarnessOptions(harnessId: string, options: HarnessOption[]): void {
  if (options.length) remember(harnessId, { options });
}

export function rememberedHarnessCommands(harnessId: string): HarnessCommand[] | undefined {
  const commands = readAll()[harnessId]?.commands;
  return Array.isArray(commands) ? commands : undefined;
}

export function rememberHarnessCommands(harnessId: string, commands: HarnessCommand[]): void {
  remember(harnessId, { commands });
}
