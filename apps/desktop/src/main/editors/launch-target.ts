export type EditorId = 'vscode' | 'cursor' | 'zed' | 'sublime';

export type LaunchTarget =
  | { kind: 'local'; path: string }
  | {
      kind: 'ssh';
      host: string;
      user?: string;
      port?: number;
      configAlias?: string;
      remotePath: string;
    };

export function buildEditorArgs(id: EditorId, target: LaunchTarget): string[] {
  if (target.kind === 'local') {
    return [target.path];
  }

  const userHost = target.user ? `${target.user}@${target.host}` : target.host;
  const userHostPort = target.port ? `${userHost}:${target.port}` : userHost;
  const authority = target.configAlias?.trim() || userHostPort;
  switch (id) {
    case 'vscode':
    case 'cursor':
      return ['--remote', `ssh-remote+${authority}`, target.remotePath];
    case 'zed':
      return [
        `ssh://${authority}${target.remotePath.startsWith('/') ? '' : '/'}${target.remotePath}`,
      ];
    case 'sublime':
      throw new Error('Sublime Text does not support SSH workspaces');
  }
}
