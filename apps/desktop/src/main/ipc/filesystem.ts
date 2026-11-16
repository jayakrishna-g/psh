import { ipcMain } from 'electron';
import { IPC } from '../../shared/channels.js';
import type {
  WorkspaceFileCreateFolderRequest,
  WorkspaceFileIndexRequest,
  WorkspaceFileListRequest,
  WorkspaceFilePreviewRequest,
  WorkspaceFileResolveRequest,
  WorkspaceFileWriteRequest,
} from '../../shared/fs-types.js';
import type { FilesystemService } from '../services/filesystem.js';

export function registerFilesystemIpc(fs: FilesystemService): void {
  ipcMain.handle(IPC.fsCreateFolder, (_e, request: WorkspaceFileCreateFolderRequest) =>
    fs.createFolder(request));
  ipcMain.handle(IPC.fsListChildren, (_e, request: WorkspaceFileListRequest) =>
    fs.listChildren(request));
  ipcMain.handle(IPC.fsInvalidateWorkspaceIndex, (_e, workspaceId: string) => {
    if (typeof workspaceId !== 'string' || !workspaceId) throw new Error('Workspace ID required');
    fs.invalidateIndex(workspaceId);
  });
  ipcMain.handle(IPC.fsIndexWorkspace, (_e, request: WorkspaceFileIndexRequest) =>
    fs.indexWorkspace(request));
  ipcMain.handle(IPC.fsPreviewFile, (_e, request: WorkspaceFilePreviewRequest) =>
    fs.previewFile(request));
  ipcMain.handle(IPC.fsWriteFile, (_e, request: WorkspaceFileWriteRequest) =>
    fs.writeFile(request));
  ipcMain.handle(IPC.fsResolvePath, (_e, request: WorkspaceFileResolveRequest) =>
    fs.resolvePath(request));
}
