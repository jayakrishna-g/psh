import { EventEmitter } from 'node:events';
import { SSH_AUTHENTICATION_READY_SEQUENCE, type PtyCreateOpts, type PtySessionInfo } from '../../shared/terminal-types.js';
import type { SSHConnectionIdentity } from './validation.js';
import { terminalSessionKey, type TerminalSshSession } from './terminal-session.js';

type AuthenticationSession = Pick<TerminalSshSession, 'ready' | 'connected' | 'replay' | 'write' | 'close' | 'on' | 'off'>;
type View = { session: AuthenticationSession; info: PtySessionInfo; key: string; unsubscribe: () => void };

/** UI views do not own the host process after authentication succeeds. */
export class AuthenticationTerminalViews extends EventEmitter {
  private readonly views = new Map<string, View>();
  constructor(private readonly sessions: { get(identity: SSHConnectionIdentity): AuthenticationSession }) { super(); }

  has(id: string): boolean { return this.views.has(id); }

  attach(id: string, target: Extract<PtyCreateOpts, { type: 'ssh' }>): { session: PtySessionInfo; replay: string } {
    if (!/^[A-Za-z0-9._:-]{1,160}$/.test(id)) throw new Error('Invalid terminal id');
    const identity = { ...target, sshPort: target.port };
    const key = terminalSessionKey(identity);
    const existing = this.views.get(id);
    if (existing) {
      if (existing.key !== key) throw new Error('Authentication terminal belongs to a different host');
      return this.replay(id)!;
    }
    const session = this.sessions.get(identity);
    const now = Date.now();
    const info: PtySessionInfo = {
      id, target, name: target.configAlias || target.host, status: 'running',
      lifetime: 'pane', workspaceId: null, cols: target.cols ?? 100, rows: target.rows ?? 30,
      attached: true, createdAt: now, updatedAt: now, exitCode: null, cwd: null, title: null,
    };
    const active = () => this.views.get(id)?.info === info;
    const data = (value: string) => { if (active()) this.emit('data', { id, data: value }); };
    const failed = (error: Error) => {
      if (!active() || info.status === 'exited') return;
      info.status = 'exited';
      info.exitCode = -1;
      data(`\r\n${error.message}\r\n`);
      this.emit('exit', { id, exitCode: -1 });
    };
    session.on('data', data);
    session.on('closed', failed);
    this.views.set(id, { session, info, key, unsubscribe: () => { session.off('data', data); session.off('closed', failed); } });
    void session.ready(true).then(() => data(SSH_AUTHENTICATION_READY_SEQUENCE)).catch(failed);
    return this.replay(id)!;
  }

  replay(id: string): { session: PtySessionInfo; replay: string } | null {
    const view = this.views.get(id);
    if (!view) return null;
    return { session: { ...view.info }, replay: view.session.replay + (view.session.connected ? SSH_AUTHENTICATION_READY_SEQUENCE : '') };
  }

  write(id: string, data: string): void {
    const view = this.views.get(id);
    if (view && !view.session.connected) view.session.write(data);
  }

  detach(id: string): void {
    const view = this.views.get(id);
    if (!view) return;
    this.views.delete(id);
    view.unsubscribe();
    const anotherView = [...this.views.values()].some((candidate) => candidate.session === view.session);
    if (!view.session.connected && !anotherView) view.session.close();
  }

  clear(): void { for (const id of [...this.views.keys()]) this.detach(id); }
}
