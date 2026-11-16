type DescribedModel = {
  description?: string;
  description_i18n?: Record<string, string>;
};

/** Match the app locale, then its base language, then the catalog fallback. */
export function modelDescription(model: DescribedModel, language: string): string {
  const translations = Object.fromEntries(Object.entries(model.description_i18n ?? {})
    .map(([locale, text]) => [locale.replaceAll('_', '-').toLowerCase(), text.trim()]));
  const locale = language.replaceAll('_', '-').toLowerCase();
  return translations[locale] || translations[locale.split('-')[0]] || model.description?.trim()
    || translations.en || '';
}
