import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';

const URL_PATTERN = /https?:\/\/[^\s<>"'`\])}]+/g;
// Sentence punctuation and markdown emphasis that ran into the link (`url**`).
const TRAILING_PUNCTUATION = /[.,;:!?'"*_~]+$/;
const LOCAL_HOSTS = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::|\/|$)/i;
// XML namespace names (an ```svg block's `xmlns`), which are identifiers, not pages.
const NAMESPACES = /^https?:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xhtml|1999\/xlink|1998\/Math\/MathML|XML\/1998\/namespace|2000\/xmlns\/?)$/i;
// Pages the agent showed inline: their library URLs are code, not sources.
const SHOWN_PAGE_TOOL = 'show_html';

/**
 * The web pages a chat drew on, newest first: links in what the user and the
 * agent wrote, and the URLs its tools were given (a fetch, a browser, a
 * search). Tool outputs are left out, so a page of search results does not
 * flood the list. Local addresses are the user's own apps, XML namespace names
 * and the code of pages shown inline are not sources either.
 */
export function collectChatSources(messages: readonly StructuredMessage[]): string[] {
  const seen = new Set<string>();
  const sources: string[] = [];
  const add = (text: string) => {
    for (const match of text.matchAll(URL_PATTERN)) {
      const url = match[0].replace(TRAILING_PUNCTUATION, '');
      if (LOCAL_HOSTS.test(url) || NAMESPACES.test(url) || seen.has(url)) continue;
      seen.add(url);
      sources.push(url);
    }
  };
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    for (let part = message.contentParts.length - 1; part >= 0; part -= 1) {
      const item = message.contentParts[part]!;
      if (item.type === 'tool_call' && item.name !== SHOWN_PAGE_TOOL) add(item.args);
    }
    add(message.content);
  }
  return sources;
}

/** A source as the card shows it: the address without its scheme or a trailing slash. */
export function sourceLabel(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/\/$/, '');
}
