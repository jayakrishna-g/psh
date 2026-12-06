import type { LlmProviderKind } from 'cairnly-runtime-bindings/types';

type ProviderMeta = { label: string; iconKey: string | null };

/**
 * Static provider_kind → fallback label + brand-icon key. The group label
 * prefers the server-derived `provider_label` (see groupByProvider); these
 * labels are only a fallback. Managed gateways do not identify a model family;
 * the Coordinator's modelBrand helper can supply that from a canonical ID.
 */
const PROVIDER_META: Record<LlmProviderKind, ProviderMeta> = {
  cairnly_gateway: { label: 'Cairnly Gateway', iconKey: null },
  openai: { label: 'OpenAI', iconKey: 'openai' },
  openai_compatible: { label: 'OpenAI-compatible', iconKey: 'cloud' },
  anthropic: { label: 'Anthropic', iconKey: 'anthropic' },
  google_gla: { label: 'Google', iconKey: 'google' },
  groq: { label: 'Groq', iconKey: 'groq' },
  openrouter: { label: 'OpenRouter', iconKey: 'openrouter' },
  deepseek: { label: 'DeepSeek', iconKey: null },
  moonshot: { label: 'Moonshot AI', iconKey: null },
  dashscope: { label: 'Alibaba Cloud Model Studio', iconKey: null },
  zhipu: { label: 'Zhipu AI', iconKey: null },
  siliconflow: { label: 'SiliconFlow', iconKey: null },
  ollama: { label: 'Ollama', iconKey: 'ollama' },
  litellm: { label: 'LiteLLM', iconKey: null },
};

const OTHER_META: ProviderMeta = { label: 'Other', iconKey: null };

export function providerMeta(kind: LlmProviderKind | null | undefined): ProviderMeta {
  return (kind && PROVIDER_META[kind]) || OTHER_META;
}
