export type ClientInstallationId = 'cairnly-cli' | 'vscode-extension';

export type ClientInstallationStatus = 'installed' | 'not_installed' | 'outdated' | 'unavailable';

export type ClientInstallation = {
  id: ClientInstallationId;
  label: string;
  status: ClientInstallationStatus;
  version: string | null;
  detail: string;
  installCommand: string | null;
  canInstall: boolean;
  installBlockedReason?: string | null;
  metadata: Record<string, unknown>;
};

export type ClientInstallationInstallResult = {
  ok: boolean;
  message: string;
  installation?: ClientInstallation | null;
};
