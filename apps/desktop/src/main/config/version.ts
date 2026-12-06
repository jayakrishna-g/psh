import electron from 'electron';

type ElectronWithApp = {
  app?: {
    getVersion?: () => string;
  };
};

function envValue(key: string): string | null {
  const value = process.env[key]?.trim();
  return value ? value : null;
}

export function desktopClientVersion(): string {
  const electronApp = typeof electron === 'object' && electron !== null
    ? (electron as ElectronWithApp).app
    : null;
  const appVersion = electronApp?.getVersion?.();
  return envValue('CAIRNLY_CLIENT_VERSION') ?? appVersion ?? '0.0.0';
}

export function requiredRuntimeVersion(): string {
  return envValue('CAIRNLY_REQUIRED_RUNTIME_VERSION') ?? desktopClientVersion();
}
