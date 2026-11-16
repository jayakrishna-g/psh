/** Execute one bounded CI test process, preserving status and complete output. */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';

export async function runTestProcess({ command, args, cwd, env, logPath,
  timeoutMs = 20 * 60_000, signal, output = true }) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid suite timeout');
  const log = createWriteStream(logPath);
  try {
    return await new Promise(resolve => {
      if (signal?.aborted) {
        log.write('Suite cancelled before launch\n');
        resolve({ exitCode: 130, reason: 'cancelled', signal: null });
        return;
      }
      const child = spawn(command, args, { cwd, env, detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', chunk => { if (output) process.stdout.write(chunk); log.write(chunk); });
      child.stderr.on('data', chunk => { if (output) process.stderr.write(chunk); log.write(chunk); });
      let reason;
      let killer;
      let killDeadline;
      const terminate = why => {
        if (reason) return;
        reason = why;
        log.write(why === 'timeout' ? `Suite exceeded ${timeoutMs} ms\n` : 'Suite cancelled\n');
        if (!child.pid) return;
        if (process.platform === 'win32') {
          killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
          killer.on('error', error => { log.write(`Tree cleanup failed: ${error.message}\n`); child.kill('SIGKILL'); });
          killDeadline = setTimeout(() => { killer.kill(); child.kill('SIGKILL'); }, 5_000);
        } else {
          try { process.kill(-child.pid, 'SIGKILL'); }
          catch (error) { if (error.code !== 'ESRCH') { log.write(`Tree cleanup failed: ${error.message}\n`); child.kill('SIGKILL'); } }
        }
      };
      const timer = setTimeout(() => terminate('timeout'), timeoutMs);
      const abort = () => terminate('cancelled');
      signal?.addEventListener('abort', abort, { once: true });
      child.on('error', error => { reason ??= 'spawn-error'; log.write(`${error.stack}\n`); });
      child.on('close', (code, exitSignal) => {
        clearTimeout(timer);
        clearTimeout(killDeadline);
        signal?.removeEventListener('abort', abort);
        resolve({ exitCode: reason === 'timeout' ? 124 : reason === 'cancelled' ? 130 : reason === 'spawn-error' ? 1 : code ?? 1,
          reason: reason ?? (exitSignal ? 'signal' : 'exit'), signal: exitSignal });
      });
    });
  } finally {
    await new Promise(resolve => log.end(resolve));
  }
}
