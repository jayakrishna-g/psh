#!/usr/bin/env node
/** Delegate the existing Runtime test gate to a native Windows SSH worker. */
import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { runTestProcess } from './runtime-test-process.mjs';

const exec = promisify(execFile);
const scripts = dirname(fileURLToPath(import.meta.url));
const repo = resolve(scripts, '../..');
const psQuote = value => `'${String(value).replaceAll("'", "''")}'`;

export function powershellCommand(source) {
  return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(source, 'utf16le').toString('base64')}`;
}

export function windowsTestConfig(env) {
  const target = env.CAIRNLY_CI_WINDOWS_TARGET ?? '';
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/.test(target)) throw new Error('Set a valid CAIRNLY_CI_WINDOWS_TARGET (user@host or SSH alias)');
  const workers = Number(env.RUNTIME_TEST_WORKERS ?? '4');
  if (!Number.isInteger(workers) || workers < 1 || workers > 32) throw new Error('workers must be an integer from 1 to 32');
  const groups = (env.CAIRNLY_CI_WINDOWS_GROUPS ?? 'all').split(',');
  if (groups.some(group => !/^[a-z][a-z-]*$/.test(group)) || new Set(groups).size !== groups.length
    || (groups.includes('all') && groups.length !== 1)) throw new Error('Invalid Windows test groups');
  const timeoutMinutes = Number(env.CAIRNLY_CI_WINDOWS_TIMEOUT_MINUTES ?? '180');
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 360) throw new Error('Windows timeout must be 1 to 360 minutes');
  return { target, workers, groups, timeoutMs: timeoutMinutes * 60000,
    identity: env.CAIRNLY_CI_WINDOWS_IDENTITY, node: env.CAIRNLY_CI_WINDOWS_NODE || 'node',
    toolchainPath: env.CAIRNLY_CI_WINDOWS_TOOLCHAIN_PATH || '', workRoot: env.CAIRNLY_CI_WINDOWS_WORK_ROOT,
  };
}

/** Reports are required, and failed/interrupted checkouts remain available. */
export async function finishRemoteTest({ run, collect, cleanup }) {
  const errors = [];
  let exitCode = 1;
  try { exitCode = await run(); } catch (error) { errors.push(String(error)); }
  try { await collect(); } catch (error) { errors.push(String(error)); exitCode ||= 1; }
  if (exitCode === 0) {
    try { await cleanup(); } catch (error) { errors.push(String(error)); exitCode = 1; }
  }
  return { exitCode, errors };
}

async function main() {
  const config = windowsTestConfig(process.env);
  const revision = process.env.HARNESS_GIT_CHECKOUT_SHA || 'HEAD';
  if (revision !== 'HEAD' && !/^[a-fA-F0-9]{40,64}$/.test(revision)) throw new Error('HARNESS_GIT_CHECKOUT_SHA must be a full commit SHA');
  const sha = (await exec('git', ['rev-parse', '--verify', `${revision}^{commit}`], { cwd: repo })).stdout.trim();
  const runId = `cairnly-ci-${sha.slice(0, 8)}-${randomUUID().slice(0, 8)}`;
  const reports = resolve(repo, process.env.CAIRNLY_CI_WINDOWS_REPORT_DIR || join('artifacts/test-results/windows', runId));
  await mkdir(reports, { recursive: true });
  const local = await mkdtemp(join(tmpdir(), 'cairnly-ci-windows-'));
  const sshOptions = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4',
    ...(config.identity ? ['-i', resolve(config.identity)] : [])];
  const remote = async source => (await exec('ssh', [...sshOptions, config.target, powershellCommand(source)],
    { timeout: 120000, maxBuffer: 1024 * 1024 })).stdout.trim();
  let remoteDir;
  try {
    await exec('git', ['archive', '--format=tar.gz', `--output=${join(local, 'source.tar.gz')}`, sha], { cwd: repo, timeout: 120000 });
    const archiveHash = createHash('sha256');
    for await (const bytes of createReadStream(join(local, 'source.tar.gz'))) archiveHash.update(bytes);
    const archiveSha256 = archiveHash.digest('hex');
    remoteDir = JSON.parse(await remote(`$ErrorActionPreference='Stop'
$base = ${config.workRoot ? psQuote(config.workRoot) : '[IO.Path]::GetTempPath()'}
$dir = Join-Path $base ${psQuote(runId)}
New-Item -ItemType Directory -Path $dir -ErrorAction Stop | Out-Null
New-Item -ItemType Directory -Path (Join-Path $dir 'reports') | Out-Null
$dir.Replace('\\','/') | ConvertTo-Json -Compress`));
    if (typeof remoteDir !== 'string' || !/^[A-Za-z]:\/[A-Za-z0-9_ .\/-]+$/.test(remoteDir)
      || !remoteDir.endsWith('/' + runId)) throw new Error('Unexpected Windows worker directory');
    console.log(`[windows-ci] ${config.target}: ${sha}; isolated checkout: ${remoteDir}; reports: ${reports}`);
    await writeFile(join(local, 'config.json'), JSON.stringify({ ...config, sha, runId, archiveSha256 }));
    await exec('scp', [...sshOptions, join(local, 'source.tar.gz'), join(local, 'config.json'),
      join(scripts, 'ci-test-windows-worker.mjs'), join(scripts, 'runtime-test-environment.mjs'), join(scripts, 'runtime-test-process.mjs'),
      `${config.target}:${remoteDir}/`], { timeout: 300000, maxBuffer: 1024 * 1024 });
    const command = powershellCommand(`$ErrorActionPreference='Stop'
Set-Location -LiteralPath ${psQuote(remoteDir)}
${config.toolchainPath ? `$env:Path = ${psQuote(config.toolchainPath)} + ';' + $env:Path` : ''}
& ${psQuote(config.node)} './ci-test-windows-worker.mjs' './config.json'
exit $LASTEXITCODE`);
    const result = await finishRemoteTest({
      run: async () => (await runTestProcess({ command: 'ssh', args: [...sshOptions, config.target, command],
        cwd: repo, env: process.env, logPath: join(reports, 'ssh.log'), timeoutMs: config.timeoutMs + 300000 })).exitCode,
      collect: async () => {
        await exec('scp', [...sshOptions, '-r', `${config.target}:${remoteDir}/reports/.`, reports], { timeout: 180000, maxBuffer: 1024 * 1024 });
        const worker = JSON.parse(await readFile(join(reports, 'worker-summary.json'), 'utf8'));
        if (worker.sha !== sha || worker.runId !== runId || !worker.completed) throw new Error('Missing or mismatched completed worker report');
        if (worker.exitCode !== 0) throw new Error(`Windows worker reported failure (${worker.exitCode})`);
      },
      cleanup: () => remote(`$ErrorActionPreference='Stop'; Remove-Item -LiteralPath ${psQuote(remoteDir)} -Recurse -Force`),
    });
    await writeFile(join(reports, 'coordinator-summary.json'), JSON.stringify({ sha, runId, target: config.target, remoteDir, ...result }, null, 2));
    if (result.exitCode) console.error(`[windows-ci] Failed; retained worker directory ${remoteDir}\n${result.errors.join('\n')}`);
    process.exitCode = result.exitCode;
  } finally {
    await rm(local, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
