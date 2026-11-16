import { stat } from 'node:fs/promises';
import { join } from 'node:path';

/** Keep archive validation, command links and direct lookup on the same rule. */
export async function resolveCommandCandidate(installDir: string, candidates: readonly string[]): Promise<string | null> {
  for (const candidate of candidates) {
    const path = join(installDir, candidate);
    try {
      if ((await stat(path)).isFile()) return path;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
  return null;
}
