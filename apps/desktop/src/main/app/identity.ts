import { access, cp, mkdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { app } from 'electron';
import { variant } from 'cairnly-runtime-bindings/node';

export type AppIdentity = {
  appId: string;
  appName: string;
  userDataPath: string;
};

export function desktopAppId(appId: string): string {
  return appId.endsWith('.desktop') ? appId : `${appId}.desktop`;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function migrateUserDataIfNeeded(source: string, target: string): Promise<boolean> {
  if (source === target || await pathExists(target) || !await pathExists(source)) return true;
  const targetParent = dirname(target);
  const tempPath = join(
    targetParent,
    `.${basename(target)}.migration-${process.pid}-${Date.now()}`,
  );

  try {
    await mkdir(targetParent, { recursive: true });
    await rm(tempPath, { recursive: true, force: true });
    await cp(source, tempPath, { recursive: true });
    await rename(tempPath, target);
    return true;
  } catch {
    await rm(tempPath, { recursive: true, force: true });
    return false;
  }
}

// The app was called Zod before it was Cairnly: "Zod Dev", "ZodBeta" and so on.
export function preRenameAppName(appName: string): string {
  return appName.replace(/Cairnly/g, 'Zod');
}

async function userDataPathForVariant(appDataPath: string, appName: string): Promise<string> {
  // Copied, not moved: an older Zod build still running keeps its own folder.
  await migrateUserDataIfNeeded(join(appDataPath, preRenameAppName(appName)), join(appDataPath, appName));

  if (variant.variant === 'prod') {
    const stablePath = join(appDataPath, appName);
    const legacyStablePath = join(appDataPath, 'zod-desktop-client');
    return await migrateUserDataIfNeeded(legacyStablePath, stablePath) ? stablePath : legacyStablePath;
  }

  if (variant.variant === 'nightly') {
    // Nightly is a new channel with no legacy installs of its own. A legacy
    // 'Zod Beta' dir (pre-fix nightly-beta dogfood builds) seeds it
    // copy-only: if the copy fails, fall back to a fresh dir — never to the
    // legacy dir, which a running ZodBeta may fall back to itself, and
    // which would put two channels on one userData dir and one
    // single-instance lock.
    const nightlyPath = join(appDataPath, appName);
    await migrateUserDataIfNeeded(join(appDataPath, 'Zod Beta'), nightlyPath);
    return nightlyPath;
  }

  if (variant.variant === 'beta') {
    const betaPath = join(appDataPath, appName);
    const legacyBetaPath = join(appDataPath, 'Zod Beta');
    return await migrateUserDataIfNeeded(legacyBetaPath, betaPath) ? betaPath : legacyBetaPath;
  }

  return join(appDataPath, appName);
}

export async function configureAppIdentity(): Promise<AppIdentity> {
  const appName = variant.appName;
  const appId = desktopAppId(variant.appId);
  const userDataPath = await userDataPathForVariant(app.getPath('appData'), appName);
  const sessionDataPath = userDataPath;
  const logsPath = join(userDataPath, 'logs');

  await Promise.all([
    mkdir(sessionDataPath, { recursive: true }),
    mkdir(logsPath, { recursive: true }),
  ]);

  app.setName(appName);
  // Wayland's GlobalShortcuts portal keys grants by the installed desktop
  // identity. Keep it aligned with electron-builder's generated .desktop file.
  if (process.platform === 'linux') {
    // Electron added the typed setter after the version currently bundled by
    // Cairnly. Use it when present; older releases derive the identity from the
    // generated .desktop entry and app user model id.
    (app as typeof app & { setDesktopName?: (name: string) => void })
      .setDesktopName?.(appId);
  }
  app.setAppUserModelId(appId);
  app.setAboutPanelOptions({
    applicationName: appName,
    applicationVersion: app.getVersion(),
  });
  app.setPath('userData', userDataPath);
  app.setPath('sessionData', sessionDataPath);
  app.setAppLogsPath(logsPath);

  return { appId, appName, userDataPath };
}
