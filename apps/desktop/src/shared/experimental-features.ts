/**
 * Features still behind a switch. Spaces (SSH workspaces), hand-off and
 * artifacts graduated and are always on; a stored value for them is ignored.
 */
export const EXPERIMENTAL_FEATURE_IDS = ['acp_harnesses', 'manager_thread'] as const;

export type ExperimentalFeatureId = (typeof EXPERIMENTAL_FEATURE_IDS)[number];

export type ExperimentalFeaturesSnapshot = Record<ExperimentalFeatureId, boolean>;

export const DEFAULT_EXPERIMENTAL_FEATURES: ExperimentalFeaturesSnapshot = {
  // External ACP agents (Qoder, Claude, Codex, …) as chat harnesses, and
  // Settings › Agents to set them up.
  acp_harnesses: false,
  manager_thread: false,
};

export function isExperimentalFeatureId(value: unknown): value is ExperimentalFeatureId {
  return typeof value === 'string'
    && (EXPERIMENTAL_FEATURE_IDS as readonly string[]).includes(value);
}

export function normalizeExperimentalFeatures(value: unknown): ExperimentalFeaturesSnapshot {
  const stored = value && typeof value === 'object'
    ? value as Partial<Record<ExperimentalFeatureId, unknown>>
    : {};
  return Object.fromEntries(
    EXPERIMENTAL_FEATURE_IDS.map((id) => [
      id,
      typeof stored[id] === 'boolean' ? stored[id] : DEFAULT_EXPERIMENTAL_FEATURES[id],
    ]),
  ) as ExperimentalFeaturesSnapshot;
}
