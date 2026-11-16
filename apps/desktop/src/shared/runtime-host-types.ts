export type RuntimeHostLifecycleStatus =
  | 'starting'
  | 'running'
  | 'restarting'
  | 'stopped'
  | 'error';

export type RuntimeHostControlAction = 'start' | 'stop' | 'restart';

export type RuntimeHostStatus = {
  lifecycle: RuntimeHostLifecycleStatus;
  runtimeUrl: string | null;
  pid: number | null;
  port: number | null;
  version: string | null;
  restartAttempt: number;
  manuallyStopped: boolean;
};

export type AutostartStatus = {
  supported: boolean;
  registered: boolean;
  enabled: boolean;
  requiresApproval: boolean;
  pathMismatch: boolean;
  detail: string | null;
};

export type RuntimeHostOverview = {
  runtime: RuntimeHostStatus;
  autostart: AutostartStatus;
  startAtLoginDesired: boolean;
};

export type TrayChatActivityItem = {
  chatId: string;
  workspaceId: string | null;
  title: string | null;
};

export type TrayActivitySummary = {
  unread: TrayChatActivityItem[];
  running: TrayChatActivityItem[];
  waitingForInput: TrayChatActivityItem[];
};

export type TrayUserIdentity = {
  name: string | null;
  username: string | null;
  email: string | null;
};
