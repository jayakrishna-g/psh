import type { StructuredMessage } from './structured.js';

/**
 * Joining history windows. A chat opens with its newest turns (`fetchChat`
 * with `turns`) and pages earlier ones in (`fetchChatHistory`); the Runtime
 * guarantees each window is exactly the tail of what the whole history would
 * give. Joining them only has to keep the newest record of each saved plan,
 * as the Runtime does for a whole history.
 */

function planSlug(message: StructuredMessage): string | null {
	return message.role === 'plan' && message.plan?.slug ? message.plan.slug : null;
}

function boundarySegment(message: StructuredMessage): number | null {
	const seq = message.metadata?.kind === 'compaction' ? message.metadata.segment_seq : null;
	return typeof seq === 'number' ? seq : null;
}

/**
 * Who a message is across reads: its durable id once it has one. A prompt
 * sent from this window keeps its renderer id (`user-1`) after the Runtime
 * commits it, with the durable id beside it in `messageId`.
 */
function durableKey(message: StructuredMessage): string {
	return message.messageId ?? message.id;
}

/** Earlier turns placed before the messages a transcript already holds. */
export function prependHistoryMessages(
	older: readonly StructuredMessage[],
	newer: readonly StructuredMessage[],
): StructuredMessage[] {
	const ids = new Set(newer.map(durableKey));
	const slugs = new Set(newer.map(planSlug).filter((slug): slug is string => slug !== null));
	const kept = older.filter((message) => {
		const slug = planSlug(message);
		return !ids.has(durableKey(message)) && (slug === null || !slugs.has(slug));
	});
	return [...kept, ...newer];
}

/**
 * The earlier messages to keep when a chat re-reads its newest turns: those
 * already loaded before the window's first message, when the window starts
 * at one of them. Null when the window does not overlap what is loaded (the
 * chat moved on by more than a window, or was rewritten): it then replaces
 * the transcript.
 */
export function messagesBeforeWindow(
	current: readonly StructuredMessage[],
	window: readonly StructuredMessage[],
): StructuredMessage[] | null {
	// Saved plans from before a window travel with it (the Plan panel reads
	// the newest one), so the window's first turn is its first other message.
	const first = window.find((message) => message.role !== 'plan');
	if (!first) return null;
	const key = durableKey(first);
	const index = current.findIndex((message) => message.role !== 'plan' && durableKey(message) === key);
	if (index <= 0) return null;
	// A compaction boundary in the rows the window replaces but not in the
	// window itself (one that carried the window's first prompt over) sits
	// before the window's start: joining would lose it. The window then
	// replaces the transcript, and paging back brings the boundary in.
	const windowBoundaries = new Set(window.map(boundarySegment).filter((seq) => seq !== null));
	if (current.slice(index).some((message) => {
		const seq = boundarySegment(message);
		return seq !== null && !windowBoundaries.has(seq);
	})) return null;
	// Every earlier row must be durable to be kept: one without a durable id
	// (a reply stopped here before its commit arrived) is not what the
	// Runtime holds. The window then replaces the transcript, and paging
	// back brings that turn in as it was saved.
	const earlier = current.slice(0, index);
	return earlier.every((message) => message.messageId != null) ? earlier : null;
}

/**
 * The durable rows live events added after a record was read: those after the
 * newest row the record shares with the transcript (all of them when it
 * shares none, as for a transcript dropped for memory and rebuilt by events).
 * A record that a turn outran keeps them after its own rows.
 */
export function messagesNewerThanRecord(
	current: readonly StructuredMessage[],
	record: readonly StructuredMessage[],
): StructuredMessage[] {
	const known = new Set(record.map(durableKey));
	let lastShared = -1;
	current.forEach((message, index) => {
		if (known.has(durableKey(message))) lastShared = index;
	});
	return current.slice(lastShared + 1).filter((message) => message.messageId != null);
}

/**
 * A record that live events outran, with what they brought kept on top: the
 * durable rows they added after it, and their version of every saved plan (a
 * live plan row and the record's copy of the same plan have different ids;
 * later plan events update the live one, and the Plan panel reads the last).
 */
export function joinNewerMessages(
	record: readonly StructuredMessage[],
	current: readonly StructuredMessage[],
): StructuredMessage[] {
	const livePlans = current.filter((message) => planSlug(message) !== null);
	const liveSlugs = new Set(livePlans.map(planSlug));
	// A boundary for a segment the record already holds is the same boundary
	// under its live id (`compaction-1`) rather than its saved one.
	const boundaries = new Set(record.map(boundarySegment).filter((seq) => seq !== null));
	const newer = messagesNewerThanRecord(current, record).filter((message) => {
		const seq = boundarySegment(message);
		return planSlug(message) === null && (seq === null || !boundaries.has(seq));
	});
	const kept = record.filter((message) => {
		const slug = planSlug(message);
		return slug === null || !liveSlugs.has(slug);
	});
	return [...kept, ...newer, ...livePlans];
}

/**
 * Earlier rows kept under a re-read window, with any compaction boundary in
 * them marked inactive when the window brings a newer one: only the newest
 * boundary is the active segment's, as in a read of the whole history.
 */
export function retireEarlierCompactions(
	earlier: readonly StructuredMessage[],
	window: readonly StructuredMessage[],
): StructuredMessage[] {
	const isBoundary = (message: StructuredMessage) => message.metadata?.kind === 'compaction';
	if (!window.some(isBoundary)) return [...earlier];
	return earlier.map((message) => (
		isBoundary(message) && message.metadata?.segment_is_active === true
			? { ...message, metadata: { ...message.metadata, segment_is_active: false } }
			: message
	));
}
