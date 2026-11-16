/**
 * Pure state machine for CLI prompt-history browsing (the ↑/↓ behavior when
 * the caret cannot move between lines).
 *
 * The composer keeps an in-progress draft. Entering history from a draft
 * snapshots it; pressing ↓ past the newest entry restores the snapshot.
 * Editing a history entry **forks it into the draft**: the edit is snapshotted
 * into the draft slot, so navigating away and back preserves the edit instead
 * of silently discarding it.
 */

export type HistoryState = {
	/** All remembered prompts, oldest first. */
	history: string[];
	/** Index into `history` while browsing, or null when the draft is shown. */
	browsingIndex: number | null;
	/** The draft text (what the user was typing before entering history). */
	draft: string;
};

export type HistoryBrowseResult = HistoryState & {
	/** Text to load into the composer, or null when nothing changes. */
	load: string | null;
};

export function initialHistoryState(draft = ''): HistoryState {
	return { history: [], browsingIndex: null, draft };
}

/**
 * Begin browsing an older entry (↑). From the draft, snapshots the draft;
 * from an entry, moves one entry older (clamped at the first).
 */
export function browseOlder(state: HistoryState): HistoryBrowseResult {
	if (state.history.length === 0) {
		return { ...state, load: null };
	}
	if (state.browsingIndex === null) {
		return {
			history: state.history,
			browsingIndex: state.history.length - 1,
			draft: state.draft,
			load: state.history[state.history.length - 1] ?? null,
		};
	}
	const nextIndex = Math.max(state.browsingIndex - 1, 0);
	if (nextIndex === state.browsingIndex) {
		return { ...state, load: null };
	}
	return {
		history: state.history,
		browsingIndex: nextIndex,
		draft: state.draft,
		load: state.history[nextIndex] ?? null,
	};
}

/**
 * Begin browsing a newer entry (↓). Past the newest entry, restores the
 * draft; from the draft, nothing happens.
 */
export function browseNewer(state: HistoryState): HistoryBrowseResult {
	if (state.browsingIndex === null) {
		return { ...state, load: null };
	}
	const nextIndex = state.browsingIndex + 1;
	if (nextIndex >= state.history.length) {
		return {
			history: state.history,
			browsingIndex: null,
			draft: state.draft,
			load: state.draft,
		};
	}
	return {
		history: state.history,
		browsingIndex: nextIndex,
		draft: state.draft,
		load: state.history[nextIndex] ?? null,
	};
}

/**
 * The user edited the currently shown text. While browsing an entry, the
 * edit becomes the new draft — leaving history later returns to the edited
 * text instead of the stale snapshot.
 */
export function recordEdit(state: HistoryState, nextText: string): HistoryState {
	if (state.browsingIndex === null) {
		return { ...state, draft: nextText };
	}
	return { history: state.history, browsingIndex: state.browsingIndex, draft: nextText };
}

/** Remember a submitted prompt and return to the draft view. */
export function recordSubmit(state: HistoryState, submitted: string): HistoryState {
	const history = state.history[state.history.length - 1] === submitted
		? state.history
		: [...state.history, submitted].slice(-100);
	return { history, browsingIndex: null, draft: '' };
}

/** Replace the whole history (e.g. seeded from a restored chat). */
export function replaceHistory(state: HistoryState, history: string[]): HistoryState {
	return { history, browsingIndex: state.browsingIndex, draft: state.draft };
}
