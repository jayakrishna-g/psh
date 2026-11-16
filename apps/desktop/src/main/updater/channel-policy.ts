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
 */
export function applyUpdaterChannelPolicy(
  updater: UpdaterChannelTarget,
  channel: DesktopUpdaterChannel,
): void {
  updater.channel = channel;
  updater.allowDowngrade = false;
  updater.allowPrerelease = channel !== 'latest';
}
