import type { StoreLlm } from '../core/types.js';

function llmMatchesId(llm: StoreLlm, llmId: string): boolean {
  return llm.llm_id === llmId;
}

export function isLlmIdInRegistry(
  llms: readonly StoreLlm[],
  llmId: string | null | undefined,
): boolean {
  return Boolean(llmId && llms.some((llm) => llmMatchesId(llm, llmId)));
}

export function resolveDefaultLlmId(
  llms: readonly StoreLlm[],
  preferredLlmId?: string | null,
): string | null {
  if (llms.length === 0) {
    return null;
  }

  if (preferredLlmId) {
    const preferred = llms.find((llm) => llmMatchesId(llm, preferredLlmId));
    if (preferred) {
      return preferred.llm_id;
    }
  }

  return llms[0]?.llm_id ?? null;
}

export function resolveValidLlmId(
  llms: readonly StoreLlm[],
  llmId: string | null | undefined,
  preferredLlmId?: string | null,
): string | null {
  if (isLlmIdInRegistry(llms, llmId)) {
    return llmId ?? null;
  }
  return resolveDefaultLlmId(llms, preferredLlmId);
}
