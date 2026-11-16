import execa from 'execa';

export type RuntimeCommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
};

export type RuntimeCommandOptions = {
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
};

export function runExecaSync(
  command: string,
  args: string[],
  options: RuntimeCommandOptions,
): RuntimeCommandResult {
  try {
    const result = execa.sync(command, args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeoutMs,
      reject: false,
      stripFinalNewline: false,
    });
    return {
      status: result.exitCode,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    };
  } catch (error) {
    const execaError = error as Error & {
      exitCode?: number;
      stdout?: string;
      stderr?: string;
    };
    return {
      status: execaError.exitCode ?? null,
      stdout: execaError.stdout ?? '',
      stderr: execaError.stderr ?? '',
      error: execaError,
    };
  }
}
