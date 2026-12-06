/**
 * Typed filesystem read errors so the `cairnly-file://` protocol handler can map
 * them to HTTP status codes (403 / 404 / 416) without string-sniffing.
 */

export class FsOutsideRootError extends Error {
  override name = 'FsOutsideRootError';
}

export class FsNotFoundError extends Error {
  override name = 'FsNotFoundError';
}

export class FsIsDirectoryError extends Error {
  override name = 'FsIsDirectoryError';
}

export class FsRangeNotSatisfiableError extends Error {
  override name = 'FsRangeNotSatisfiableError';
  constructor(readonly size: number, message = 'Range not satisfiable') {
    super(message);
  }
}
