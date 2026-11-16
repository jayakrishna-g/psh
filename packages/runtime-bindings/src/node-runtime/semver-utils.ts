type ParsedSemverLikeVersion = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
  prereleaseNumber: number | null;
};

function normalizeBetaShorthand(value: string): string {
  return value.trim().replace(/^v/, '').replace(
    /^(\d+\.\d+\.\d+)b(\d+)$/,
    '$1-beta.$2',
  );
}

function parseSemverLikeVersion(value: string): ParsedSemverLikeVersion | null {
  const normalized = normalizeBetaShorthand(value);
  const match = normalized.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z]+)(?:\.(\d+))?)?$/);
  if (match) {
    return {
      major: Number.parseInt(match[1]!, 10),
      minor: Number.parseInt(match[2]!, 10),
      patch: Number.parseInt(match[3]!, 10),
      prerelease: match[4] ?? null,
      prereleaseNumber: match[5] ? Number.parseInt(match[5], 10) : null,
    };
  }

  const coerced = normalized.match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!coerced) return null;
  return {
    major: Number.parseInt(coerced[1]!, 10),
    minor: Number.parseInt(coerced[2] ?? '0', 10),
    patch: Number.parseInt(coerced[3] ?? '0', 10),
    prerelease: null,
    prereleaseNumber: null,
  };
}

function formatSemverLikeVersion(version: ParsedSemverLikeVersion): string {
  const base = `${version.major}.${version.minor}.${version.patch}`;
  if (!version.prerelease) return base;
  const suffix = version.prereleaseNumber === null ? version.prerelease : `${version.prerelease}.${version.prereleaseNumber}`;
  return `${base}-${suffix}`;
}

export function normalizeSemverLikeVersion(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  const parsed = parseSemverLikeVersion(value);
  return parsed ? formatSemverLikeVersion(parsed) : null;
}

function numericSegments(value: string): number[] {
  return value
    .split(/[^0-9]+/)
    .filter(Boolean)
    .map((segment) => Number.parseInt(segment, 10))
    .filter((segment) => Number.isFinite(segment));
}

export function compareSemverLikeVersions(left: string, right: string): number {
  const leftVersion = normalizeSemverLikeVersion(left);
  const rightVersion = normalizeSemverLikeVersion(right);
  if (leftVersion && rightVersion) {
    const leftParsed = parseSemverLikeVersion(leftVersion);
    const rightParsed = parseSemverLikeVersion(rightVersion);
    if (leftParsed && rightParsed) {
      for (const key of ['major', 'minor', 'patch'] as const) {
        if (leftParsed[key] > rightParsed[key]) return 1;
        if (leftParsed[key] < rightParsed[key]) return -1;
      }
      if (!leftParsed.prerelease && rightParsed.prerelease) return 1;
      if (leftParsed.prerelease && !rightParsed.prerelease) return -1;
      if (leftParsed.prerelease && rightParsed.prerelease) {
        if (leftParsed.prerelease > rightParsed.prerelease) return 1;
        if (leftParsed.prerelease < rightParsed.prerelease) return -1;
        const leftPrereleaseNumber = leftParsed.prereleaseNumber ?? 0;
        const rightPrereleaseNumber = rightParsed.prereleaseNumber ?? 0;
        if (leftPrereleaseNumber > rightPrereleaseNumber) return 1;
        if (leftPrereleaseNumber < rightPrereleaseNumber) return -1;
      }
      return 0;
    }
  }

  const leftSegments = numericSegments(left);
  const rightSegments = numericSegments(right);
  const maxLength = Math.max(leftSegments.length, rightSegments.length);
  for (let index = 0; index < maxLength; index += 1) {
    const leftValue = leftSegments[index] ?? 0;
    const rightValue = rightSegments[index] ?? 0;
    if (leftValue > rightValue) return 1;
    if (leftValue < rightValue) return -1;
  }
  return 0;
}

export function isSemverLikeGte(actual: string, required: string): boolean {
  return compareSemverLikeVersions(actual, required) >= 0;
}
