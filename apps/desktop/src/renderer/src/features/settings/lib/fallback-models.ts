import type { StoreLlm } from 'cairnly-runtime-bindings/types';

export function fallbackModelOptions(regular: StoreLlm[], incognito: StoreLlm[]): StoreLlm[] {
  const models = new Map<string, StoreLlm>();
  for (const model of [...regular, ...incognito]) {
    if (!model.runtime_managed) continue;
    // Regular and Incognito catalogs share gateway IDs; keep the first.
    if (!models.has(model.llm_id)) models.set(model.llm_id, model);
  }
  return [...models.values()];
}
