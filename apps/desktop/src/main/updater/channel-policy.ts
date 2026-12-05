export type DesktopUpdaterChannel = 'latest' | 'beta' | 'nightly';

type UpdaterChannelTarget = {
  channel: string | null;
  allowDowngrade: boolean;
  allowPrerelease: boolean;
};

/**
 * electron-updater's channel setter enables downgrades as a side effect.
 * Reset that flag after assigning the channel so an older feed entry can never
 * replace a newer installed Desktop build.
 *
 * `allowPrerelease` only changes how the GitHub Releases provider picks a
 * release (the gateway feed ignores it). Beta publishes GitHub prereleases, so
 * it has to look past `/releases/latest`. Stable and nightly publish ordinary
 * releases, each in its own repository (see electron-builder.config.cjs):
 * nightly versions carry `-beta.N` tags, which the prerelease lookup would
 * never match to the `nightly` channel.
 */
export function applyUpdaterChannelPolicy(
  updater: UpdaterChannelTarget,
  channel: DesktopUpdaterChannel,
): void {
  updater.channel = channel;
  updater.allowDowngrade = false;
  updater.allowPrerelease = channel === 'beta';
}
