import type { CatalogKindFilter } from './catalog';

export type CatalogErrors = {
  /** skills.sh */
  skills?: string;
  /** The Official MCP Registry. */
  mcp?: string;
  installed?: string;
};

function pick<T extends Record<string, string | undefined>>(source: T, keys: Array<keyof T>): Partial<T> {
  return Object.fromEntries(
    keys.filter((key) => source[key]).map((key) => [key, source[key]]),
  ) as Partial<T>;
}

/** Errors for the catalog behind the active category (installed state is always shown). */
export function catalogErrorsForSelection(errors: CatalogErrors, kindFilter: CatalogKindFilter): CatalogErrors {
  return kindFilter === 'skills' ? pick(errors, ['skills', 'installed']) : pick(errors, ['mcp', 'installed']);
}
