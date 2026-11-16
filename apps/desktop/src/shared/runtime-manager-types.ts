export type RuntimeManagerInstanceStatus = 'running' | 'stale' | 'stopped';

/** The runtime's own logs. A feature's log (`<name>.log`, from the runtime's `feature_log`) has none. */
export type RuntimeManagerLogKind = 'runtime' | 'onboarding' | 'server' | 'access' | 'lazy';

export type RuntimeManagerLogFile = {
  /** Which of the runtime's own logs this is; null for a feature's log. */
  kind: RuntimeManagerLogKind | null;
  /** Its name in the folder, e.g. `runtime.log` or `mcp.log`: what the Logs page asks for. */
  fileName: string;
  path: string;
  exists: boolean;
  size: number | null;
  /** Kept one file per start, so earlier starts' files can be opened too. */
  perStart: boolean;
};

/** Per-group lazy-dependency install status, surfaced for debugging. */
export type RuntimeManagerLazyDependency = {
  group: string;
  path: string;
  exists: boolean;
  size: number | null;
  status: string | null;
  attempt: number | null;
  lastSucceededAt: string | null;
  lastError: string | null;
};

export type RuntimeManagerInstance = {
  id: string;
  version: string;
  client: string;
  scope: string;
  dir: string;
  logsDir: string;
  lockPath: string;
  runtimeLogPath: string;
  onboardingLogPath: string;
  serverLogPath: string;
  accessLogPath: string;
  logs: RuntimeManagerLogFile[];
  lazyDependencies: RuntimeManagerLazyDependency[];
  status: RuntimeManagerInstanceStatus;
  pid: number | null;
  port: number | null;
  runtimeUrl: string | null;
  healthy: boolean;
  uptime: number | null;
  lockVersion: string | null;
  healthVersion: string | null;
  startedAt: string | null;
  error: string | null;
};

export type RuntimeManagerOverview = {
  runtimeHome: string;
  scannedAt: number;
  activeCount: number;
  instances: RuntimeManagerInstance[];
};

export type RuntimeManagerLogReadResult = {
  instanceId: string;
  /** The log read: its current file's name (`runtime.log`, `mcp.log`). */
  log: string;
  path: string;
  exists: boolean;
  text: string;
  size: number;
  bytesRead: number;
  truncated: boolean;
  modifiedAt?: number;
  error?: string;
};

export type RuntimeManagerElectronLogReadResult = {
  path: string;
  exists: boolean;
  /** The tail of the file, starting at a whole line when `truncated`. */
  text: string;
  size: number;
  bytesRead: number;
  truncated: boolean;
  modifiedAt?: number;
  error?: string;
};

/**
 * A file of a log kept one per launch or start: the desktop's `main.log` and
 * a runtime's `runtime.log`, `server.log` and `access.log` for the one running
 * now, `<name>.<started>.log` for earlier ones.
 */
export type LaunchLogFile = {
  fileName: string;
  path: string;
  size: number;
  modifiedAt: number;
  /** The launch (or runtime start) running now. */
  current: boolean;
  /** When the file's first entry was written. */
  startedAt: number | null;
  /** False for a file that continues a long launch's log. */
  startsLaunch: boolean;
  /** The app version that launch ran, when its launch line says. */
  version: string | null;
};
