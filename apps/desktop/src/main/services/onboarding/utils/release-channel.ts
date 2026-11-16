export function isBetaReleaseSignal(
  variantName: string | null | undefined,
  releaseVersion: string | null | undefined,
  releaseChannel: string | null | undefined,
): boolean {
  const variant = typeof variantName === 'string' ? variantName.trim().toLowerCase() : '';
  const version = typeof releaseVersion === 'string' ? releaseVersion.trim().toLowerCase() : '';
  const channel = typeof releaseChannel === 'string' ? releaseChannel.trim().toLowerCase() : '';
  // Nightly shares the beta version line, so it carries the same signals.
  return variant === 'beta' || variant === 'nightly' || channel === 'beta' || channel === 'nightly'
    || version.includes('-beta') || /\d+b\d+/.test(version);
}
