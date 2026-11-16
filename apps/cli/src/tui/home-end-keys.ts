/**
 * Home/End key detection for the CLI composer.
 *
 * Ink 5's `useInput` neither exposes `key.home` / `key.end` flags nor passes
 * the escape sequences through intact: it strips the leading ESC and then
 * blanks the `input` of every key named in `nonAlphanumericKeys`, which
 * includes home/end. The only reliable signal left is the (ESC-stripped)
 * remainder of the sequence, so recognize those forms here.
 */

export type HomeEndKey = 'home' | 'end';

/** The xterm/rxvt/application-mode sequences, with and without the ESC prefix. */
const HOME_SEQUENCES = new Set(['\u001b[H', '\u001bOH', '\u001b[1~', '[H', 'OH', '[1~']);
const END_SEQUENCES = new Set(['\u001b[F', '\u001bOF', '\u001b[4~', '[F', 'OF', '[4~']);

/**
 * Classify a keypress sequence (as Ink's `useInput` delivers it) as Home,
 * End, or neither. Pure; safe on any input.
 */
export function parseHomeEnd(input: string): HomeEndKey | null {
	if (HOME_SEQUENCES.has(input)) {
		return 'home';
	}
	if (END_SEQUENCES.has(input)) {
		return 'end';
	}
	return null;
}
