import { useTranslation } from 'react-i18next';
import {
  resolveToolLabelLocale,
  type ToolLabelLocale,
} from 'cairnly-runtime-bindings/tool-labels';

/**
 * The label locale for the current app language. Every component that renders
 * tool-call labels (transcript rows, subagent panels, task previews, approval
 * rows) must resolve the locale through this hook so the whole transcript
 * switches language together — resolving it inline per component is how the
 * approval sheet and subagent panel were left rendering English verbs inside
 * a Chinese UI.
 */
export function useToolLabelLocale(): ToolLabelLocale {
  const { i18n } = useTranslation();
  return resolveToolLabelLocale(i18n.resolvedLanguage ?? i18n.language);
}
