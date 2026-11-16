declare module 'marked-terminal' {
	interface TerminalRendererOptions {
		showSectionPrefix?: boolean;
		tab?: number;
		width?: number;
	}
	class TerminalRenderer {
		constructor(options?: TerminalRendererOptions);
	}
	export default TerminalRenderer;
}
