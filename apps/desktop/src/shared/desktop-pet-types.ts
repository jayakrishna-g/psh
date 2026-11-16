import type { TrayChatActivityItem } from './runtime-host-types.js';

export const MAX_PET_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_PET_ATTACHMENTS = 10;
export type PetPromptAttachment = { name: string; type: string; bytes: Uint8Array };
export type PetPrompt = { text: string; attachments: PetPromptAttachment[] };

/** Bound binary IPC before a native panel can allocate a chat or retain bytes. */
export function normalizePetPrompt(value: unknown): PetPrompt | null {
  const request = typeof value === 'string' ? { text: value, attachments: [] } : value;
  if (!request || typeof request !== 'object') return null;
  const { text, attachments } = request as Partial<PetPrompt>;
  if (typeof text !== 'string' || text.length > 32_000 || !Array.isArray(attachments)
    || attachments.length > MAX_PET_ATTACHMENTS) return null;
  let total = 0;
  for (const file of attachments) {
    if (!file || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 512
      || typeof file.type !== 'string' || file.type.length > 128 || !(file.bytes instanceof Uint8Array)) return null;
    total += file.bytes.byteLength;
    if (total > MAX_PET_ATTACHMENT_BYTES) return null;
  }
  return text.trim() || attachments.length ? { text: text.trim(), attachments } : null;
}

export type PetMenuRequest = {
  labels: Record<'unread' | 'running' | 'waiting' | 'empty' | 'unavailable' | 'untitled' | 'openGhost' | 'reset' | 'hide', string>;
};

export type PetMenuAction = 'openGhost' | 'reset' | 'hide';
export type PetDisplayMode = 'always' | 'shortcut';
/** A pointer drag of the Pet window, which follows the OS cursor in main. */
export type PetDragPhase = 'start' | 'move' | 'end' | 'cancel';
/** `chat` is the compact draft; `conversation` is the full, persistent ChatShell. */
export type PetPanel = 'chat' | 'conversation' | 'notifications' | 'catch-up' | 'app-shot' | null;
export type PetNotification = TrayChatActivityItem & {
  /** null means No project; undefined means the workspace is not available. */
  workspaceLabel?: string | null;
  reason?: 'completed' | 'approval' | 'input' | 'plan';
  detail?: string;
  completedAt?: number;
};
export type PetNotifications = { unread: PetNotification[]; waiting: PetNotification[] };
/** Only the companion's already-joined chats, never a global activity publisher. */
export type PetStreamActivity = {
  invocationId: string;
  observedChatKeys: string[];
  workingChatKeys: string[];
  waiting: PetNotification[];
};
export type PetActivity = {
  working: boolean;
  /** Fresh renderer observations override the slower native Runtime poll. */
  observedChatKeys?: string[];
  /** Workspace/chat compound keys let Pet merge its own streams without double counting. */
  workingChatKeys?: string[];
  completedTurn: number;
  unreadCount?: number;
  notifications?: PetNotifications;
  /** false is unavailable, not a successful observation of zero tasks. */
  activityKnown?: boolean;
};
