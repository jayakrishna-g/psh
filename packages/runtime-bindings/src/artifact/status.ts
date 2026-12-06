/**
 * How an artifact page tells its host it has rendered or failed, so the host
 * can show something better than a blank frame while it builds and a way to
 * get it fixed when it breaks. Opt-in (`ArtifactPageOptions.reportStatus`):
 * pages built without it never post.
 *
 * The page posts `{type: ARTIFACT_STATUS_MESSAGE, state: 'rendered'}` once it
 * has mounted, and `{type, state: 'error', title, message}` for a load or
 * render failure, before or after that. The host reads them with
 * `parseArtifactStatus`.
 */

export const ARTIFACT_STATUS_MESSAGE = 'cairnly-artifact:status';

export type ArtifactStatus =
	| { state: 'rendered' }
	| {
			state: 'error';
			/** What failed: "This artifact could not be loaded", "Runtime error", "Slide 2 crashed"… */
			title: string;
			/** The error's message, without a stack. */
			message: string;
	  };

const MAX_TEXT = 2000;

function text(value: unknown, fallback: string): string {
	return typeof value === 'string' && value.trim() ? value.slice(0, MAX_TEXT) : fallback;
}

/** A status message from an artifact page, or null for anything else. */
export function parseArtifactStatus(data: unknown): ArtifactStatus | null {
	if (!data || typeof data !== 'object') return null;
	const message = data as Record<string, unknown>;
	if (message.type !== ARTIFACT_STATUS_MESSAGE) return null;
	if (message.state === 'rendered') return { state: 'rendered' };
	if (message.state === 'error') {
		return { state: 'error', title: text(message.title, 'Error'), message: text(message.message, '') };
	}
	return null;
}

/**
 * Module-script code that defines `reportStatus(state, detail)` for a page.
 * Posts only from inside a frame: a capture page is its window's top document.
 */
export function statusReporterScript(enabled: boolean): string {
	if (!enabled) return 'const reportStatus = () => {};';
	return `const reportStatus = (state, detail) => {
  if (window.parent === window) return;
  window.parent.postMessage({ type: ${JSON.stringify(ARTIFACT_STATUS_MESSAGE)}, state, ...detail }, '*');
};`;
}

/**
 * For a plain HTML artifact: report it rendered once its document is parsed
 * (its markup is on screen), without waiting for every image or library.
 */
export const HTML_STATUS_SCRIPT = `<script>(function () {
  if (window.parent === window) return;
  var done = function () { window.parent.postMessage({ type: ${JSON.stringify(ARTIFACT_STATUS_MESSAGE)}, state: 'rendered' }, '*'); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', done); else done();
})();</script>`;
