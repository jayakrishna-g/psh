import type { ContentPart } from 'cairnly-runtime-bindings/structured';

/** needs_you notifies the user; fyi only marks the conversation unread. */
export type ManagerUrgency = 'needs_you' | 'fyi';
export type ManagerUserMessage = { id: string; content: string; urgency: ManagerUrgency };

/** Only a successful tool return publishes a message; streamed arguments do not. */
export function managerUserMessage(part: ContentPart): ManagerUserMessage | null {
  if (part.type !== 'tool_call' || part.name !== 'show_user_message'
    || part.state !== 'completed' || part.isError || !part.output || part.output.length > 160_000) return null;
  try {
    const result: unknown = JSON.parse(part.output);
    if (!result || typeof result !== 'object' || !('kind' in result) || !('message' in result)
      || result.kind !== 'manager_user_message' || typeof result.message !== 'string'
      || !result.message.trim() || Array.from(result.message).length > 12_000) return null;
    const urgency = 'urgency' in result && result.urgency === 'needs_you' ? 'needs_you' : 'fyi';
    return { id: part.id, content: result.message, urgency };
  } catch { return null; }
}

/** A turn's first needs_you message, else its first message; null when it stayed silent. */
export function mostUrgentManagerMessage(parts: readonly ContentPart[]): ManagerUserMessage | null {
  let first: ManagerUserMessage | null = null;
  for (const part of parts) {
    const message = managerUserMessage(part);
    if (message?.urgency === 'needs_you') return message;
    first ??= message;
  }
  return first;
}

export function managerMessageContent(parts: readonly ContentPart[], fallback: string, error?: string | null) {
  const published = parts.flatMap(part => {
    const message = managerUserMessage(part);
    return message ? [message] : [];
  });
  // Replies from before display messages: their text, which has no urgency.
  const legacy: Array<Pick<ManagerUserMessage, 'id' | 'content'>> = [];
  parts.forEach((part, index) => {
    if (part.type !== 'text' || (error && part.content.trim() === error.trim())) return;
    if (parts[index - 1]?.type === 'text' && legacy.length) legacy[legacy.length - 1].content += part.content;
    else if (part.content.trim()) legacy.push({ id: `text-${index}`, content: part.content });
  });
  const messages = published.length ? published : legacy.length ? legacy
    : fallback.trim() && fallback.trim() !== error?.trim() ? [{ id: 'fallback', content: fallback }] : [];
  return {
    messages,
    workParts: parts.filter(part => part.type !== 'text' && !managerUserMessage(part)),
    text: messages.map(message => message.content).join('\n\n'),
  };
}
