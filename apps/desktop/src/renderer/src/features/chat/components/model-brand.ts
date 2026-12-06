import type { StoreLlm } from 'cairnly-runtime-bindings/types';
import { providerMeta } from './provider-meta';

/** Canonical model IDs identify a family; user-editable display labels do not. */
export function modelBrand(model: Partial<StoreLlm> | null | undefined, savedId = ''): string | null {
  const id = (model?.llm_id || savedId).toLowerCase();
  const name = (model?.model_name || id).toLowerCase();
  if (/(?:^|[/:_-])claude(?:$|[._-])/.test(name)) return 'anthropic';
  if (/(?:^|[/:_-])(?:gpt|codex|o[134])(?:$|[._-])/.test(name)) return 'openai';
  if (/(?:^|[/:_-])gemini(?:$|[._-])/.test(name)) return 'google';
  return providerMeta(model?.provider_kind).iconKey;
}
