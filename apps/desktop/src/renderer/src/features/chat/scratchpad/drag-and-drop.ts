import { WORKSPACE_FILE_DRAG_TYPE } from '@/features/files/lib/file-drag';

export const CHAT_DRAG_MIME_TYPE = 'application/x-cairnly-chat';
export const FILE_DRAG_MIME_TYPE = 'Files';

const SAFE_RUNTIME_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_CHAT_DRAG_PAYLOAD_CHARACTERS = 512;

export type ChatDragPayload = {
  workspaceId: string;
  chatId: string;
};

export type ScratchpadDropKind = 'conversation' | 'files';

export type DroppedScratchpadFolder = {
  displayName: string;
  path: string;
};

export type DroppedLocalItems = {
  files: File[];
  folders: DroppedScratchpadFolder[];
  unresolvedFolderNames: string[];
};

type EntryCapableDataTransferItem = DataTransferItem & {
  getAsEntry?: () => FileSystemEntry | null;
};

function isChatDragPayload(value: unknown): value is ChatDragPayload {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.workspaceId === 'string'
    && SAFE_RUNTIME_ID.test(candidate.workspaceId)
    && typeof candidate.chatId === 'string'
    && SAFE_RUNTIME_ID.test(candidate.chatId);
}

export function serializeChatDragPayload(payload: ChatDragPayload): string {
  if (!isChatDragPayload(payload)) throw new TypeError('Invalid Chat drag payload.');
  return JSON.stringify(payload);
}

export function parseChatDragPayload(raw: string): ChatDragPayload | null {
  if (!raw || raw.length > MAX_CHAT_DRAG_PAYLOAD_CHARACTERS) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return isChatDragPayload(value)
      ? { workspaceId: value.workspaceId, chatId: value.chatId }
      : null;
  } catch {
    return null;
  }
}

export function writeChatDragPayload(
  dataTransfer: DataTransfer,
  payload: ChatDragPayload,
): void {
  dataTransfer.setData(CHAT_DRAG_MIME_TYPE, serializeChatDragPayload(payload));
  // Dock splits behave like a move while composer attachment is a copy. The
  // source Chat remains persisted in both cases, so permit either cursor.
  dataTransfer.effectAllowed = 'copyMove';
}

export function readChatDragPayload(dataTransfer: DataTransfer): ChatDragPayload | null {
  try {
    const raw = dataTransfer.getData(CHAT_DRAG_MIME_TYPE);
    return raw ? parseChatDragPayload(raw) : null;
  } catch {
    return null;
  }
}

export function scratchpadDropKind(
  dataTransfer: { types: Iterable<string> },
): ScratchpadDropKind | null {
  const types = Array.from(dataTransfer.types);
  if (types.includes(CHAT_DRAG_MIME_TYPE)) return 'conversation';
  if (types.includes(FILE_DRAG_MIME_TYPE)) return 'files';
  return null;
}

/**
 * What a drag over the composer would add. Files dragged from the workspace
 * tree are already where the agent works, so the composer mentions them by
 * path instead of uploading a copy that would go stale.
 */
export type ComposerDropKind = ScratchpadDropKind | 'workspace-files';

export function composerDropKind(
  dataTransfer: { types: Iterable<string> },
): ComposerDropKind | null {
  if (Array.from(dataTransfer.types).includes(WORKSPACE_FILE_DRAG_TYPE)) return 'workspace-files';
  return scratchpadDropKind(dataTransfer);
}

/**
 * Whether a drag is over a composer's input box (`data-composer-drop-zone`).
 * Docks that also accept drags stand down there: dockview handles `dragover`
 * in the capture phase, ahead of the composer, and would otherwise cover the
 * box with its own drop overlay.
 */
export function isOverComposerDropZone(event: Pick<Event, 'target'>): boolean {
  const target = event.target as Partial<Element> | null;
  return typeof target?.closest === 'function'
    && target.closest('[data-composer-drop-zone]') !== null;
}

function droppedEntry(item: DataTransferItem): FileSystemEntry | null {
  const candidate = item as EntryCapableDataTransferItem;
  try {
    return candidate.getAsEntry?.() ?? candidate.webkitGetAsEntry?.() ?? null;
  } catch {
    return null;
  }
}

function fallbackFileForEntry(
  files: readonly File[],
  usedFiles: ReadonlySet<File>,
  entry: FileSystemEntry | null,
): File | null {
  if (!entry) return null;
  return files.find((file) => !usedFiles.has(file) && file.name === entry.name) ?? null;
}

/**
 * Split an OS drop into uploadable file bytes and live directory locators.
 * Directory entries must never enter the Blob upload path: their File object
 * is only a renderer-side handle that Electron can map back to the selected
 * on-disk directory.
 */
export function partitionDroppedLocalItems(
  dataTransfer: Pick<DataTransfer, 'files' | 'items'>,
  resolvePath: (file: File) => string,
): DroppedLocalItems {
  const fallbackFiles = Array.from(dataTransfer.files);
  const usedFiles = new Set<File>();
  const result: DroppedLocalItems = {
    files: [],
    folders: [],
    unresolvedFolderNames: [],
  };
  const items = Array.from(dataTransfer.items).filter((item) => item.kind === 'file');
  if (items.length === 0) {
    result.files.push(...fallbackFiles);
    return result;
  }

  for (const item of items) {
    const entry = droppedEntry(item);
    const file = item.getAsFile() ?? fallbackFileForEntry(fallbackFiles, usedFiles, entry);
    if (file) usedFiles.add(file);

    if (entry?.isDirectory) {
      let path = '';
      if (file) {
        try {
          path = resolvePath(file).trim();
        } catch {
          // A directory can be identified without yielding an Electron-backed
          // File handle. Report it instead of uploading a fake empty file.
        }
      }
      const displayName = entry.name.trim() || file?.name.trim() || 'Folder';
      if (path) result.folders.push({ displayName, path });
      else result.unresolvedFolderNames.push(displayName);
      continue;
    }

    if (file) result.files.push(file);
  }
  return result;
}
