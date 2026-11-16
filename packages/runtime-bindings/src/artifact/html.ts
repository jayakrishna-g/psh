/** Small helpers for HTML artifact pages. */

/** `markup` just before the page's last `</body>`, or at its end when it has none. */
export function appendToBody(html: string, markup: string): string {
	const close = html.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i);
	return close === -1 ? `${html}\n${markup}` : `${html.slice(0, close)}${markup}\n${html.slice(close)}`;
}
