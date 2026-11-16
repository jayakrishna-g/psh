/** Desktop-host opt-in; never sourced from renderer storage or workspace config. */
export function customLlmProvidersEnabled(env: Record<string, string | undefined>): boolean {
  const value = env.ZOD_ENABLE_CUSTOM_LLM_PROVIDERS?.trim().toLowerCase();
  return value === 'true' || value === '1';
}
