import { EXPERIMENTAL_FEATURE_IDS, type ExperimentalFeatureId } from '@shared/experimental-features';
import type { SettingsTranslations } from '@/lib/i18n-types';

type ExperimentalFeatureMetadata = {
  labelKey: keyof SettingsTranslations;
  descriptionKey: keyof SettingsTranslations;
};

const EXPERIMENTAL_FEATURE_METADATA: Record<ExperimentalFeatureId, ExperimentalFeatureMetadata> = {
  acp_harnesses: {
    labelKey: 'experimental_acp_harnesses',
    descriptionKey: 'experimental_acp_harnesses_desc',
  },
  manager_thread: {
    labelKey: 'experimental_manager_thread',
    descriptionKey: 'experimental_manager_thread_desc',
  },
};

/**
 * The experimental switches Settings shows, with their strings. Settings hides
 * its Experimental page when the list is empty.
 */
export const EXPERIMENTAL_FEATURE_SETTINGS: ReadonlyArray<{ id: ExperimentalFeatureId } & ExperimentalFeatureMetadata> =
  EXPERIMENTAL_FEATURE_IDS.map((id) => ({
    id,
    ...EXPERIMENTAL_FEATURE_METADATA[id],
  }));
