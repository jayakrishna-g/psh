export type SSHConnectionIdentity = {
  host?: unknown;
  user?: unknown;
  sshPort?: unknown;
  identityFile?: unknown;
  configAlias?: unknown;
};

export type ValidatedSSHConnectionIdentity = {
  host: string;
  user: string;
  sshPort: number;
  identityFile?: string;
  configAlias?: string;
  target: string;
};

const SSH_TOKEN_CONTROL_OR_SPACE = /[\u0000-\u0020\u007f]/u;
const SSH_PATH_CONTROL = /[\u0000-\u001f\u007f]/u;

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new Error(`SSH ${label} must be a string.`);
  }
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`SSH ${label} cannot be empty.`);
  }
  return normalized;
}

function validateDestinationToken(value: string, label: string): string {
  if (value.startsWith('-') || SSH_TOKEN_CONTROL_OR_SPACE.test(value)) {
    throw new Error(`SSH ${label} contains unsupported characters.`);
  }
  return value;
}

export function isValidSshConfigAlias(value: unknown): value is string {
  if (typeof value !== 'string' || value !== value.trim() || !value) return false;
  return !value.startsWith('-') && !value.includes('@') && !SSH_TOKEN_CONTROL_OR_SPACE.test(value);
}

export function validateSshPort(value: unknown, label = 'port'): number {
  const port = value === undefined || value === null ? 22 : value;
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65_535) {
    throw new Error(`SSH ${label} must be an integer between 1 and 65535.`);
  }
  return port as number;
}

export function normalizeSshConnectionIdentity(
  identity: SSHConnectionIdentity,
): ValidatedSSHConnectionIdentity {
  const configAlias = optionalString(identity.configAlias, 'config alias');
  if (configAlias && !isValidSshConfigAlias(configAlias)) {
    throw new Error('SSH config alias contains unsupported characters.');
  }

  const hostValue = optionalString(identity.host, 'host') ?? '';
  const userValue = optionalString(identity.user, 'user') ?? '';
  const host = hostValue ? validateDestinationToken(hostValue, 'host') : '';
  const user = userValue ? validateDestinationToken(userValue, 'user') : '';
  if (host.includes('@')) {
    throw new Error('SSH host must not contain a user separator.');
  }
  if (user.includes('@')) {
    throw new Error('SSH user must not contain a host separator.');
  }
  if (!configAlias && !host) {
    throw new Error('SSH connection requires a host or config alias.');
  }

  const identityFile = optionalString(identity.identityFile, 'identity file');
  if (identityFile && SSH_PATH_CONTROL.test(identityFile)) {
    throw new Error('SSH identity file contains unsupported characters.');
  }

  const sshPort = validateSshPort(identity.sshPort);
  const target = configAlias ?? (user ? `${user}@${host}` : host);
  validateDestinationToken(target, 'destination');

  return {
    host,
    user,
    sshPort,
    ...(identityFile ? { identityFile } : {}),
    ...(configAlias ? { configAlias } : {}),
    target,
  };
}
