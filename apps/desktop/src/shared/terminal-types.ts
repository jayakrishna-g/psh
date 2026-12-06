export type PtySessionLifetime = 'pane' | 'workspace';

export type PtySessionStatus = 'running' | 'exited';

/** Invisible OSC sequence emitted after an interactive SSH login succeeds. */
export const SSH_AUTHENTICATION_READY_SEQUENCE = '\x1b]777;CairnlySshReady\x07';

export type PtyTarget =
  | { type: 'local'; cwd: string }
  | {
      type: 'ssh';
      host: string;
      user?: string;
      port?: number;
      cwd?: string;
      identityFile?: string;
      configAlias?: string;
      sessionMode?: 'shell' | 'authentication';
    };

export type PtyCreateOpts = PtyTarget & {
  cols?: number;
  rows?: number;
  workspaceId?: string;
  lifetime?: PtySessionLifetime;
  name?: string;
};

export type PtySessionInfo = {
  id: string;
  name: string;
  status: PtySessionStatus;
  target: PtyTarget;
  lifetime: PtySessionLifetime;
  workspaceId: string | null;
  cols: number;
  rows: number;
  attached: boolean;
  createdAt: number;
  updatedAt: number;
  exitCode: number | null;
  cwd: string | null;
  title: string | null;
};

export type PtyCreateResult =
  | { ok: true; session: PtySessionInfo; replay?: string }
  | { ok: false; error: string };

export type PtyReplayResult =
  | { ok: true; session: PtySessionInfo; replay: string }
  | { ok: false; error: string };

export type PtyRestartResult =
  | { ok: true; session: PtySessionInfo }
  | { ok: false; error: string };
