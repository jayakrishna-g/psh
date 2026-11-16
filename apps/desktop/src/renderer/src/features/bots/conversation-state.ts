import type { BotConversationPage, BotMessage, CompanyBot } from "./api";

export const botConversationIdentity = (bot: CompanyBot) =>
  `${bot.id}:${bot.kind ?? "chat_completions"}:${bot.revision ?? ""}`;

export function completionReplyLabel(
  message: Pick<BotMessage, "status" | "error_code">,
): string {
  const labels: Record<string, string> = {
    bots_endpoint_auth: "endpoint_auth_error",
    bots_endpoint_rate_limited: "endpoint_rate_limited",
    bots_endpoint_timeout: "reply_timeout",
    bots_endpoint_protocol: "reply_protocol_error",
    bots_endpoint_unavailable: "endpoint_unavailable",
    bots_storage_unavailable: "storage_error",
    bots_account_changed: "account_changed",
  };
  return (
    (message.error_code && labels[message.error_code]) ||
    (message.status === "cancelled"
      ? "reply_stopped"
      : message.status === "interrupted"
        ? "reply_interrupted"
        : "reply_failed")
  );
}

/** A history request can finish after a newer reply snapshot has arrived. */
export function mergeCompletionHistory(
  incoming: BotConversationPage,
  cached: BotConversationPage | undefined,
  latest: boolean,
): BotConversationPage {
  const newer = new Map(cached?.items.map((message) => [message.id, message]));
  const items = new Map<string, BotMessage>();
  for (const message of incoming.items) {
    const previous = newer.get(message.id);
    items.set(
      message.id,
      previous && (previous.version ?? 0) > (message.version ?? 0)
        ? previous
        : message,
    );
  }
  if (latest) {
    const floor =
      incoming.has_more && incoming.items.length
        ? Math.min(...incoming.items.map((message) => message.created_at))
        : 0;
    for (const message of cached?.items ?? []) {
      if (
        message.request_id &&
        message.created_at >= floor &&
        !items.has(message.id)
      )
        items.set(message.id, message);
    }
  }
  return {
    ...incoming,
    items: [...items.values()].sort((a, b) => a.created_at - b.created_at),
  };
}
