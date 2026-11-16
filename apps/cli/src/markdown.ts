import { marked } from 'marked';
import TerminalRenderer from 'marked-terminal';

const renderer = new TerminalRenderer({
	showSectionPrefix: false,
	tab: 2,
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
marked.setOptions({ renderer: renderer as any });

export function renderMarkdownToTerminal(content: string): string {
	if (!content.trim()) {
		return '';
	}
	try {
		const result = marked.parse(content);
		if (typeof result !== 'string') {
			return content;
		}
		return result.trimEnd();
	} catch {
		return content;
	}
}
