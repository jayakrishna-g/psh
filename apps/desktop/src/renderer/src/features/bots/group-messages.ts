import type { BotMessage } from "./api";

export function groupBotMessages(messages: BotMessage[]): BotMessage[][] {
  const groups: BotMessage[][] = [];
  for (const message of messages) {
    const group = groups[groups.length - 1];
    const previous = group?.[group.length - 1];
    if (
      previous &&
      previous.is_mine === message.is_mine &&
      previous.created_at > 0 &&
      message.created_at > 0 &&
      message.created_at - previous.created_at <= 5 * 60_000 &&
      new Date(message.created_at).toDateString() ===
        new Date(previous.created_at).toDateString()
    ) {
      group.push(message);
    } else {
      groups.push([message]);
    }
  }
  return groups;
}
