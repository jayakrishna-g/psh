export type ToolchainErrorClass =
  | 'artifact_repo_unreachable'
  | 'artifact_repo_unauthorized'
  | 'manifest_missing_platform'
  | 'manifest_invalid'
  | 'network_partial'
  | 'checksum_mismatch'
  | 'permission_denied'
  | 'disk_full'
  | 'corrupt_archive'
  | 'unsupported_platform'
  | 'unknown';

export type ToolchainErrorInfo = Record<string, unknown> & {
  class?: ToolchainErrorClass;
};

export class ToolchainError extends Error {
  readonly info: ToolchainErrorInfo;

  constructor(name: string, message: string, options: { cause?: Error; info?: ToolchainErrorInfo } = {}) {
    super(message, { cause: options.cause });
    this.name = name;
    this.info = options.info ?? {};
  }
}

export class ArtifactRepoUnreachableError extends ToolchainError {
  constructor(url: string, cause?: Error) {
    super('ArtifactRepoUnreachableError', `Internal artifact repository is offline (${url})`, {
      cause,
      info: { url, class: 'artifact_repo_unreachable' },
    });
  }
}

export class ArtifactRepoUnauthorizedError extends ToolchainError {
  constructor(url: string, statusCode: number, cause?: Error) {
    super('ArtifactRepoUnauthorizedError', `Authentication to artifact repo failed (${statusCode}).`, {
      cause,
      info: { url, statusCode, class: 'artifact_repo_unauthorized' },
    });
  }
}

export class ManifestMissingPlatformError extends ToolchainError {
  constructor(name: string, version: string, platform: string, arch: string) {
    super('ManifestMissingPlatformError', `No managed build of ${name}@${version} for ${platform}-${arch}.`, {
      info: { name, version, platform, arch, class: 'manifest_missing_platform' },
    });
  }
}

export class ManifestInvalidError extends ToolchainError {
  constructor(url: string, reason: string, cause?: Error) {
    super('ManifestInvalidError', `Manifest at ${url} is invalid: ${reason}`, {
      cause,
      info: { url, class: 'manifest_invalid' },
    });
  }
}

export class NetworkPartialError extends ToolchainError {
  constructor(url: string, bytesRead: number, totalBytes: number, cause?: Error) {
    super('NetworkPartialError', `Download was interrupted at ${bytesRead}/${totalBytes} bytes from ${url}.`, {
      cause,
      info: { url, bytesRead, totalBytes, class: 'network_partial' },
    });
  }
}

export class ChecksumMismatchError extends ToolchainError {
  constructor(url: string, expected: string, actual: string) {
    super('ChecksumMismatchError', 'Download was corrupted (sha256 mismatch).', {
      info: { url, expected, actual, class: 'checksum_mismatch' },
    });
  }
}

export class PermissionDeniedError extends ToolchainError {
  constructor(path: string, cause?: Error) {
    super('PermissionDeniedError', `Permission denied writing to ${path}.`, {
      cause,
      info: { path, class: 'permission_denied' },
    });
  }
}

export class DiskFullError extends ToolchainError {
  constructor(path: string, requiredBytes: number, cause?: Error) {
    super('DiskFullError', `Not enough disk space; need ${formatBytes(requiredBytes)} free.`, {
      cause,
      info: { path, requiredBytes, class: 'disk_full' },
    });
  }
}

export class CorruptArchiveError extends ToolchainError {
  constructor(path: string, cause?: Error) {
    super('CorruptArchiveError', `Archive extraction failed (${path}).`, {
      cause,
      info: { path, class: 'corrupt_archive' },
    });
  }
}

export class UnsupportedPlatformError extends ToolchainError {
  constructor(platform: string, arch: string) {
    super('UnsupportedPlatformError', `Unsupported runtime toolchain platform: ${platform}-${arch}.`, {
      info: { platform, arch, class: 'unsupported_platform' },
    });
  }
}

export class UnknownToolchainError extends ToolchainError {
  constructor(message: string, cause?: Error, info: ToolchainErrorInfo = {}) {
    super('UnknownToolchainError', message, {
      cause,
      info: { ...info, class: info.class ?? 'unknown' },
    });
  }
}

export function classifyToolchainError(err: unknown, ctx: { url?: string; path?: string } = {}): ToolchainError {
  if (err instanceof ToolchainError) return err;
  if (!(err instanceof Error)) {
    return new UnknownToolchainError(String(err));
  }

  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOTFOUND' || code === 'ECONNREFUSED' || code === 'EAI_AGAIN') {
    return new ArtifactRepoUnreachableError(ctx.url ?? 'unknown', err);
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new PermissionDeniedError(ctx.path ?? 'unknown', err);
  }
  if (code === 'ENOSPC') {
    return new DiskFullError(ctx.path ?? 'unknown', 0, err);
  }
  if (err.name === 'AbortError') {
    return new UnknownToolchainError('Download cancelled', err, { aborted: true });
  }
  return new UnknownToolchainError(err.message, err, ctx);
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
