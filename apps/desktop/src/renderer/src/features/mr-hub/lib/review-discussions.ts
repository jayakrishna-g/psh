import type { DiffLineAnnotation } from '@pierre/diffs/react';

export type ReviewAuthor = {
  username?: string;
  name?: string;
  avatarUrl?: string;
};

export type ReviewNote = {
  id: string;
  body: string;
  author?: ReviewAuthor;
  createdAt?: string;
};

export type ReviewPosition = {
  oldPath?: string;
  newPath?: string;
  side: 'additions' | 'deletions';
  line: number;
};

export type ReviewThread = {
  id: string;
  notes: ReviewNote[];
  position?: ReviewPosition;
  resolved: boolean;
  resolvable: boolean;
  updatedAt?: string;
};

export type ReviewThreadAnnotation = DiffLineAnnotation<ReviewThread> & {
  filePaths: string[];
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : null;
}

function asPositiveLine(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function asPath(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function parsePosition(value: unknown): ReviewPosition | undefined {
  const position = asRecord(value);
  if (!position) return undefined;

  const oldPath = asPath(position.old_path);
  const newPath = asPath(position.new_path);
  if (!oldPath && !newPath) return undefined;

  const range = asRecord(position.line_range);
  const rangeEnd = asRecord(range?.end);
  const rangeType = rangeEnd?.type;
  const rangeNewLine = asPositiveLine(rangeEnd?.new_line);
  const rangeOldLine = asPositiveLine(rangeEnd?.old_line);

  // GitLab displays a multiline thread after the final selected line. Match
  // that placement instead of anchoring the card to the range's first line.
  if (rangeType === 'old' && rangeOldLine) {
    return { oldPath, newPath, side: 'deletions', line: rangeOldLine };
  }
  if (rangeType === 'new' && rangeNewLine) {
    return { oldPath, newPath, side: 'additions', line: rangeNewLine };
  }
  if (rangeNewLine) {
    return { oldPath, newPath, side: 'additions', line: rangeNewLine };
  }
  if (rangeOldLine) {
    return { oldPath, newPath, side: 'deletions', line: rangeOldLine };
  }

  const newLine = asPositiveLine(position.new_line);
  const oldLine = asPositiveLine(position.old_line);
  if (newLine) {
    return { oldPath, newPath, side: 'additions', line: newLine };
  }
  if (oldLine) {
    return { oldPath, newPath, side: 'deletions', line: oldLine };
  }
  // File-level and outdated diff notes can retain paths after GitLab drops a
  // usable line coordinate. Pierre reserves line 0 for this exact placement.
  return {
    oldPath,
    newPath,
    side: newPath ? 'additions' : 'deletions',
    line: 0,
  };
}

function parseAuthor(value: unknown): ReviewAuthor | undefined {
  const author = asRecord(value);
  if (!author) return undefined;
  const username = asPath(author.username);
  const name = asPath(author.name);
  const avatarUrl = asPath(author.avatar_url);
  return username || name || avatarUrl
    ? { username, name, avatarUrl }
    : undefined;
}

function timestamp(value?: string): number {
  if (!value) return 0;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

export function parseReviewDiscussions(
  items: Array<Record<string, unknown>>,
): ReviewThread[] {
  const threads: ReviewThread[] = [];

  for (const [discussionIndex, discussion] of items.entries()) {
    if (!Array.isArray(discussion.notes)) continue;

    const notes: ReviewNote[] = [];
    let position: ReviewPosition | undefined;
    let resolved = discussion.resolved === true;
    let resolvable = false;

    for (const [noteIndex, rawNote] of discussion.notes.entries()) {
      const note = asRecord(rawNote);
      if (!note || note.system === true) continue;
      const body = typeof note.body === 'string' ? note.body.trim() : '';
      if (!body) continue;

      const createdAt =
        typeof note.created_at === 'string' ? note.created_at : undefined;
      notes.push({
        id: String(note.id ?? `${discussionIndex}-${noteIndex}`),
        body,
        author: parseAuthor(note.author),
        createdAt,
      });

      position ??= parsePosition(note.position);
      resolved ||= note.resolved === true;
      resolvable ||= note.resolvable === true;
    }

    if (notes.length === 0) continue;
    const updatedAt = notes.reduce<string | undefined>(
      (latest, note) =>
        timestamp(note.createdAt) > timestamp(latest) ? note.createdAt : latest,
      undefined,
    );
    threads.push({
      id: String(discussion.id ?? `discussion-${discussionIndex}`),
      notes,
      position,
      resolved,
      resolvable,
      updatedAt,
    });
  }

  return threads.sort(
    (left, right) => timestamp(right.updatedAt) - timestamp(left.updatedAt),
  );
}

export function reviewThreadsToAnnotations(
  threads: ReviewThread[],
): ReviewThreadAnnotation[] {
  return threads.flatMap((thread) => {
    if (!thread.position) return [];
    const { newPath, oldPath, side, line } = thread.position;
    const filePaths = Array.from(
      new Set(
        [newPath, oldPath].filter((path): path is string => Boolean(path)),
      ),
    );
    if (filePaths.length === 0) return [];
    return [{ filePaths, side, lineNumber: line, metadata: thread }];
  });
}

function reviewThreadPath(thread: ReviewThread): string {
  return thread.position?.newPath ?? thread.position?.oldPath ?? '';
}

/**
 * Keep review navigation aligned with the diff: file path first, then line.
 * GitLab resolves a discussion as a thread, so replies do not inflate the
 * unresolved count or create duplicate navigation stops.
 */
export function orderReviewThreads(threads: ReviewThread[]): ReviewThread[] {
  return threads
    .filter((thread) => Boolean(thread.position))
    .slice()
    .sort((left, right) => {
      const pathOrder = reviewThreadPath(left).localeCompare(
        reviewThreadPath(right),
        undefined,
        { numeric: true },
      );
      if (pathOrder !== 0) return pathOrder;
      const lineOrder =
        (left.position?.line ?? 0) - (right.position?.line ?? 0);
      return lineOrder !== 0 ? lineOrder : left.id.localeCompare(right.id);
    });
}

export function orderUnresolvedReviewThreads(
  threads: ReviewThread[],
): ReviewThread[] {
  return orderReviewThreads(threads.filter((thread) => !thread.resolved));
}
