/**
 * The requirement check behind a template card.
 *
 * A hook rather than a per-card query: it asks GitLab and Harness once
 * per page, not once per card. It lives apart from TemplateCard.tsx for
 * the same reason group-icons.ts does -- that file exports components
 * only.
 */
import { useQuery } from '@tanstack/react-query';

import { fetchGitlabStatus, fetchHarnessStatus } from '@/features/mr-hub/api';

import type { Template, TemplateRequirement } from './templates';

/**
 * Which of a template's requirements are known to be missing.
 *
 * Only GitLab and Harness can be checked from here -- a checked-out repo is
 * not visible until a project is chosen in the form. That is stated as a
 * requirement, never as a failure.
 */
export function useUnmetRequirements(runtimeUrl: string) {
  // Same keys MR Hub uses, so a token saved there is reflected here at once.
  const gitlab = useQuery({
    queryKey: ['mr-hub', 'gitlab-status', runtimeUrl],
    queryFn: () => fetchGitlabStatus(runtimeUrl),
    enabled: Boolean(runtimeUrl),
    staleTime: 30_000,
  });
  const harness = useQuery({
    queryKey: ['mr-hub', 'harness-status', runtimeUrl],
    queryFn: () => fetchHarnessStatus(runtimeUrl),
    enabled: Boolean(runtimeUrl),
    staleTime: 30_000,
  });

  return (template: Template): TemplateRequirement[] =>
    template.requires.filter(
      (req) =>
        (req === 'gitlab' && gitlab.data?.connected === false) ||
        (req === 'harness' && harness.data?.connected === false),
    );
}
