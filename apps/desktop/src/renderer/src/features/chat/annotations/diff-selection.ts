import { parsePatchFiles, type FileDiffMetadata } from '@pierre/diffs';

/** The display parser trims whitespace; annotation snapshots must not. */
export function parseAnnotationDiff(
  patch: string | undefined,
): FileDiffMetadata | null {
  if (!patch?.trim()) return null;
  try {
    return parsePatchFiles(patch).flatMap((entry) => entry.files)[0] ?? null;
  } catch {
    return null;
  }
}

/** Extract the selected side using the source offsets of each visible hunk. */
export function selectedDiffText(
  file: FileDiffMetadata,
  side: 'additions' | 'deletions',
  start: number,
  end: number,
): string {
  const source = side === 'additions' ? file.additionLines : file.deletionLines;
  const lines: string[] = [];
  for (let lineNumber = start; lineNumber <= end; lineNumber += 1) {
    const hunk = file.hunks.find((candidate) => {
      const hunkStart =
        side === 'additions'
          ? candidate.additionStart
          : candidate.deletionStart;
      const count =
        side === 'additions'
          ? candidate.additionCount
          : candidate.deletionCount;
      return lineNumber >= hunkStart && lineNumber < hunkStart + count;
    });
    if (!hunk) continue;
    const hunkStart =
      side === 'additions' ? hunk.additionStart : hunk.deletionStart;
    const sourceStart =
      side === 'additions' ? hunk.additionLineIndex : hunk.deletionLineIndex;
    const value = source[sourceStart + lineNumber - hunkStart];
    if (value != null) lines.push(value);
  }
  // Pierre retains each source line's terminator, including a missing EOF
  // newline. Adding a separator would alter the immutable quoted snapshot.
  return lines.join('');
}
