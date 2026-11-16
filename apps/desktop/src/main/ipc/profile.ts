import { ipcMain } from 'electron';
import log from 'electron-log/main.js';
import { runtimeAuthHeaders } from 'zod-runtime-bindings/node';
import { IPC } from '../../shared/channels.js';
import type {
  DesktopProfile,
  DesktopDailyUsage,
  DesktopTopModel,
  DesktopProfileUser,
  DesktopUsageTotals,
  DesktopUsageMetrics,
} from '../../shared/profile-types.js';
import type { Orchestrator } from '../workspaces/orchestrator.js';
import { desktopHttp } from '../net/desktop-fetch.js';

const USAGE_PERIOD_DAYS = 365;

type JsonObject = Record<string, unknown>;

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function emptyUsage(status: DesktopUsageMetrics['status'], error?: string): DesktopUsageMetrics {
  const to = new Date();
  const from = new Date(to.getTime() - (USAGE_PERIOD_DAYS - 1) * 24 * 60 * 60 * 1000);
  return {
    source: 'local_runtime',
    status,
    periodDays: USAGE_PERIOD_DAYS,
    from: from.toISOString().slice(0, 10),
    to: to.toISOString().slice(0, 10),
    generatedAt: null,
    totals: {
      chats: null,
      turns: null,
      workspaces: null,
      totalTokens: null,
      activeDays: null,
    },
    topModel: null,
    dailyUsage: [],
    ...(error ? { error } : {}),
  };
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function numberValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function integerValue(value: unknown): number | null {
  const number = numberValue(value);
  return number === null ? null : Math.trunc(number);
}

function objectValue(value: unknown): JsonObject | null {
  return isJsonObject(value) ? value : null;
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function normalizeUser(raw: unknown): DesktopProfileUser | null {
  if (!isJsonObject(raw)) return null;
  const id = stringValue(raw.id);
  if (!id) return null;
  return {
    id,
    username: stringValue(raw.username),
    email: stringValue(raw.email),
    name: stringValue(raw.name),
    display_name: stringValue(raw.display_name),
    avatar_url: stringValue(raw.avatar_url),
    roles: Array.isArray(raw.roles)
      ? raw.roles.filter((role): role is string => typeof role === 'string')
      : undefined,
    team_id: stringValue(raw.team_id),
    profile: isJsonObject(raw.profile) ? raw.profile : undefined,
    preferences: isJsonObject(raw.preferences) ? raw.preferences : undefined,
    created_at: stringValue(raw.created_at),
    updated_at: stringValue(raw.updated_at),
  };
}

/** The signed-in user, as the runtime's whoami reports it from Supabase. */
async function fetchAuthUser(runtimeUrl: string): Promise<DesktopProfileUser | null> {
  const response = await desktopHttp(`${stripTrailingSlash(runtimeUrl)}/api/auth/whoami`, {
    headers: {
      ...runtimeAuthHeaders(),
      Accept: 'application/json',
    },
  });
  if (response.status === 401) return null;
  if (!response.ok) {
    throw new Error(`runtime whoami returned ${response.status}`);
  }
  return normalizeUser(await response.json());
}

function normalizeTotals(raw: unknown): DesktopUsageTotals {
  const value = objectValue(raw);
  return {
    chats: integerValue(value?.chats),
    turns: integerValue(value?.turns),
    workspaces: integerValue(value?.workspaces),
    totalTokens: integerValue(value?.total_tokens ?? value?.totalTokens),
    activeDays: integerValue(value?.active_days ?? value?.activeDays),
  };
}

function normalizeDailyUsage(raw: unknown): DesktopDailyUsage[] {
  return arrayValue(raw)
    .map((entry): DesktopDailyUsage | null => {
      const value = objectValue(entry);
      const date = stringValue(value?.date);
      if (!date) return null;
      return {
        date,
        totalTokens: integerValue(value?.total_tokens ?? value?.totalTokens) ?? 0,
        chatCount: integerValue(value?.chat_count ?? value?.chatCount) ?? 0,
        turnCount: integerValue(value?.turn_count ?? value?.turnCount) ?? 0,
      };
    })
    .filter((entry): entry is DesktopDailyUsage => entry !== null);
}

function normalizeTopModel(raw: unknown): DesktopTopModel | null {
  const value = objectValue(raw);
  const model = stringValue(value?.model);
  if (!model) return null;
  return {
    model,
    chatCount: integerValue(value?.chat_count ?? value?.chatCount) ?? 0,
    totalTokens: integerValue(value?.total_tokens ?? value?.totalTokens),
  };
}

function normalizeUsage(raw: unknown): DesktopUsageMetrics {
  if (!isJsonObject(raw)) return emptyUsage('error', 'usage endpoint returned invalid payload');
  const fallback = emptyUsage('error');
  const status = raw.status === 'ready'
    || raw.status === 'unauthenticated'
    || raw.status === 'error'
    ? raw.status
    : 'error';

  return {
    source: 'local_runtime',
    status,
    periodDays: integerValue(raw.period_days ?? raw.periodDays) ?? fallback.periodDays,
    from: stringValue(raw.from) ?? fallback.from,
    to: stringValue(raw.to) ?? fallback.to,
    generatedAt: stringValue(raw.generated_at ?? raw.generatedAt),
    totals: normalizeTotals(raw.totals),
    topModel: normalizeTopModel(raw.top_model ?? raw.topModel),
    dailyUsage: normalizeDailyUsage(raw.daily_usage ?? raw.dailyUsage),
    ...(stringValue(raw.error) ? { error: stringValue(raw.error) as string } : {}),
  };
}

async function fetchUsageMetrics(runtimeUrl: string): Promise<DesktopUsageMetrics> {
  const params = new URLSearchParams({ days: String(USAGE_PERIOD_DAYS) });
  const response = await desktopHttp(`${stripTrailingSlash(runtimeUrl)}/api/profile/activity?${params.toString()}`, {
    headers: {
      ...runtimeAuthHeaders(),
      Accept: 'application/json',
    },
  });
  if (response.status === 401) return emptyUsage('unauthenticated');
  if (!response.ok) {
    throw new Error(`runtime profile activity endpoint returned ${response.status}`);
  }
  return normalizeUsage(await response.json());
}

export function registerProfileIpc(orchestrator: Orchestrator): void {
  ipcMain.handle(IPC.getProfile, async (): Promise<DesktopProfile> => {
    let runtimeUrl: string | null = null;
    let runtimeAuthenticated = false;
    try {
      const runtime = await orchestrator.ensureAppRuntime();
      runtimeUrl = runtime.runtimeUrl;
      runtimeAuthenticated = runtime.authenticated;
    } catch (error) {
      log.warn('[profile] failed to ensure local runtime:', error instanceof Error ? error.message : String(error));
    }

    let user: DesktopProfileUser | null = null;
    if (runtimeAuthenticated && runtimeUrl) {
      try {
        user = await fetchAuthUser(runtimeUrl);
      } catch (error) {
        log.warn('[profile] failed to fetch the signed-in user:', error instanceof Error ? error.message : String(error));
      }
    }

    return {
      user,
      usage: runtimeUrl
        ? await fetchUsageMetrics(runtimeUrl).catch((error) => {
          const message = error instanceof Error ? error.message : String(error);
          log.warn('[profile] failed to fetch usage metrics:', message);
          return emptyUsage('error', message);
        })
        : emptyUsage('error', 'local runtime is unavailable'),
    };
  });
}
