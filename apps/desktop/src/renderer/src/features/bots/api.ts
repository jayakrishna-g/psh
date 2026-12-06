import { runtimeResponse } from "cairnly-runtime-bindings/api";
import {
  consumeBotCompletionEvents,
  type BotCompletionSnapshot,
} from "./completion-events";
export {
  consumeBotCompletionEvents,
  type BotCompletionSnapshot,
} from "./completion-events";

export interface CompanyBot {
  id: string;
  name: string;
  description: string;
  is_agent: boolean;
  kind?: "chat_completions" | "a2a";
  revision?: string;
  source?: "company" | "personal";
}

export interface BotMessage {
  id: string;
  text: string;
  kind: string;
  is_mine: boolean;
  created_at: number;
  deleted: boolean;
  streaming?: boolean;
  request_id?: string;
  status?: "streaming" | "complete" | "cancelled" | "interrupted" | "error";
  error_code?: string | null;
  version?: number;
}

export interface BotCatalog {
  items: CompanyBot[];
  has_more: boolean;
  page_token?: string | null;
}

export interface BotConversationPage {
  items: BotMessage[];
  has_more: boolean;
  page_token: string | null;
  chat_url?: string | null;
}

export interface BotsConnection {
  accountId: string;
  runtimeUrl: string;
  key: string;
  enabled: boolean;
  isCurrent: () => boolean;
}

async function request<T>(
  connection: BotsConnection,
  path: string,
  signal: AbortSignal,
  {
    cursor,
    body,
    revision,
    query,
    method,
  }: {
    cursor?: string | null;
    body?: unknown;
    revision?: string;
    query?: string;
    method?: "DELETE";
  } = {},
): Promise<T> {
  signal.throwIfAborted();
  if (!connection.isCurrent()) throw new Error("This bot connection changed.");
  const params = new URLSearchParams({ account_id: connection.accountId });
  if (cursor) params.set("page_token", cursor);
  if (query !== undefined) params.set("query", query);
  if (revision) params.set("bot_revision", revision);
  const response = await runtimeResponse(
    connection.runtimeUrl,
    `/api/bots${path}?${params}`,
    {
      signal,
      timeout: 50_000,
      retry: 0,
      ...(method ? { method } : {}),
      ...(body
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    },
  );
  const data = (
    response.status === 204 ? undefined : await response.json()
  ) as T;
  signal.throwIfAborted();
  if (!connection.isCurrent()) throw new Error("This bot connection changed.");
  return data;
}

export function fetchBots(
  connection: BotsConnection,
  signal: AbortSignal,
  query = "",
  cursor?: string | null,
) {
  return request<BotCatalog>(connection, "", signal, { query, cursor });
}

export type AddPersonalBot = {
  name: string;
  description: string;
  kind?: "a2a";
  agent_card_url: string;
};

export function addPersonalBot(
  connection: BotsConnection,
  body: AddPersonalBot,
  signal: AbortSignal,
) {
  return request<CompanyBot>(connection, "/personal", signal, { body });
}

export function removePersonalBot(
  connection: BotsConnection,
  botId: string,
  signal: AbortSignal,
) {
  return request<void>(
    connection,
    `/personal/${encodeURIComponent(botId)}`,
    signal,
    {
      method: "DELETE",
    },
  );
}

export async function fetchBotMetadata(
  connection: BotsConnection,
  botId: string,
  signal: AbortSignal,
) {
  const bot = await request<CompanyBot>(
    connection,
    `/${encodeURIComponent(botId)}`,
    signal,
  );
  if (
    bot.id !== botId ||
    typeof bot.name !== "string" ||
    !["chat_completions", "a2a"].includes(bot.kind ?? "")
  )
    throw new Error("The bot is unavailable. Refresh the directory.");
  return bot;
}

export function fetchBotMessages(
  connection: BotsConnection,
  bot: CompanyBot,
  cursor: string | null,
  signal: AbortSignal,
) {
  return request<BotConversationPage>(
    connection,
    `/${encodeURIComponent(bot.id)}/completions/messages`,
    signal,
    { cursor, revision: bot.revision },
  );
}

async function completionStream(
  connection: BotsConnection,
  bot: CompanyBot,
  requestId: string,
  signal: AbortSignal,
  onSnapshot: (snapshot: BotCompletionSnapshot) => void | Promise<void>,
  text?: string,
) {
  signal.throwIfAborted();
  if (!connection.isCurrent())
    throw new DOMException("This bot connection changed.", "AbortError");
  const params = new URLSearchParams({ account_id: connection.accountId });
  if (bot.revision) params.set("bot_revision", bot.revision);
  const path = `/api/bots/${encodeURIComponent(bot.id)}/completions${text === undefined ? `/${encodeURIComponent(requestId)}` : ""}?${params}`;
  const response = await runtimeResponse(connection.runtimeUrl, path, {
    signal,
    timeout: 30_000,
    retry: 0,
    ...(text === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text,
            request_id: requestId,
            bot_revision: bot.revision,
          }),
        }),
  });
  await consumeBotCompletionEvents(response, requestId, signal, (snapshot) => {
    if (!connection.isCurrent())
      throw new DOMException("This bot connection changed.", "AbortError");
    return onSnapshot(snapshot);
  });
}

export function streamBotCompletion(
  connection: BotsConnection,
  bot: CompanyBot,
  text: string,
  requestId: string,
  signal: AbortSignal,
  onSnapshot: (snapshot: BotCompletionSnapshot) => void | Promise<void>,
) {
  return completionStream(connection, bot, requestId, signal, onSnapshot, text);
}

export function watchBotCompletion(
  connection: BotsConnection,
  bot: CompanyBot,
  requestId: string,
  signal: AbortSignal,
  onSnapshot: (snapshot: BotCompletionSnapshot) => void | Promise<void>,
) {
  return completionStream(connection, bot, requestId, signal, onSnapshot);
}

export function cancelBotCompletion(
  connection: BotsConnection,
  bot: CompanyBot,
  requestId: string,
  signal: AbortSignal,
) {
  return request<BotCompletionSnapshot>(
    connection,
    `/${encodeURIComponent(bot.id)}/completions/${encodeURIComponent(requestId)}/cancel`,
    signal,
    { body: {}, revision: bot.revision },
  );
}
