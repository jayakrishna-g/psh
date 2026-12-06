import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';

export type PlanMessageModel = {
  slug: string;
  name: string;
  isActive: boolean;
  preview: string;
};

export function getPlanMessageModel(message: Pick<StructuredMessage, 'role' | 'content' | 'plan'>): PlanMessageModel | null {
  if (message.role !== 'plan') return null;
  const slug = message.plan?.slug?.trim() || '';
  const name = message.plan?.name?.trim() || slug || 'Plan';
  const normalized = message.content.replace(/\s+/g, ' ').trim();
  const preview = normalized.length > 140 ? `${normalized.slice(0, 140)}...` : normalized;
  return {
    slug,
    name,
    isActive: Boolean(message.plan?.isActive),
    preview,
  };
}

export function getLatestActivePlanMessageModel(
  messages: readonly Pick<StructuredMessage, 'role' | 'content' | 'plan'>[],
): PlanMessageModel | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const model = getPlanMessageModel(messages[index]);
    if (!model) continue;
    return model.isActive ? model : null;
  }
  return null;
}
