/**
 * A row of the chat's details card: its icon, a one-line label, and what
 * trails it. Shared so controls that live elsewhere (the MR action, Open in
 * GitLab) lay out as the card's own rows when they sit in it.
 */
export const DETAIL_ROW_CLASS = 'cairnly-detail-row flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left';

/** The row as a button: it lights on hover and dims when it cannot act. */
export const DETAIL_ROW_ACTION_CLASS = `${DETAIL_ROW_CLASS} outline-hidden transition-colors focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50`;

/** Its leading icon: a brand mark keeps its own colors, a line icon is muted. */
export const DETAIL_ROW_ICON_CLASS = 'size-4 shrink-0';
