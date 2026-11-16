/**
 * Hand-off moves a Chat and its project folder from one Space to another, so
 * the task continues on the other machine. Electron main streams the project
 * and the Chat between the two Space Runtimes; see `main/services/handoff`.
 */
import type { SpaceRuntimeOwner } from './space-types.js';

/** A Space endpoint exactly as the renderer observed it when the user chose it. */
export type HandoffEndpoint = { spaceId: string; runtimeUrl: string; generation: number };

export type HandoffPreflightRequest = {
  accountId: string;
  source: HandoffEndpoint & { workspaceId: string };
  target: HandoffEndpoint;
};

export type HandoffFilesMode = 'create' | 'update';

/** What the hand-off will do; the target Runtime chooses where the project goes. */
export type HandoffPreflight = {
  projectName: string;
  /** `create`: a fresh copy; `update`: the copy (or original folder) it already has. */
  mode: HandoffFilesMode;
  /** The project returns to the folder it started from on the target. */
  returning: boolean;
  destinationPath: string;
  targetHost: string;
};

export type HandoffStartRequest = {
  /** Renderer-chosen id that correlates progress events and cancellation. */
  handoffId: string;
  owner: SpaceRuntimeOwner;
  source: HandoffEndpoint & { workspaceId: string; chatId: string };
  target: HandoffEndpoint;
  archiveSource: boolean;
};

export type HandoffPhase =
  | 'preparing'
  | 'packing'
  | 'transferring'
  | 'unpacking'
  | 'registering'
  | 'moving-chat'
  | 'finishing';

export type HandoffProgress = {
  handoffId: string;
  phase: HandoffPhase;
  /** Archive bytes sent so far while transferring. */
  transferred?: number;
  total?: number | null;
  /** False once the target has the project; stopping then would split the task. */
  cancellable: boolean;
};

export type HandoffResult = {
  handoffId: string;
  targetSpaceId: string;
  workspaceId: string;
  chatId: string;
  workspaceRoot: string;
  mode: HandoffFilesMode;
  files: number;
  archivedSource: boolean;
  /** Where destination work the hand-off replaced is kept. */
  backups: string[];
  warnings: string[];
};

export const HANDOFF_PHASES: readonly HandoffPhase[] = [
  'preparing',
  'packing',
  'transferring',
  'unpacking',
  'registering',
  'moving-chat',
  'finishing',
];
