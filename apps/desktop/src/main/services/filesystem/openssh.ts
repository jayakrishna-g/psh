import type {
  WorkspaceFileCreateFolderRequest,
  WorkspaceFileCreateFolderResult,
  WorkspaceFileIndexRequest,
  WorkspaceFileIndexResult,
  WorkspaceFileListRequest,
  WorkspaceFileListResult,
  WorkspaceFilePreviewRequest,
  WorkspaceFilePreviewResult,
  WorkspaceFileResolveRequest,
  WorkspaceFileResolveResult,
  WorkspaceFileWriteRequest,
  WorkspaceFileWriteResult,
} from '../../../shared/fs-types.js';
import type { ByteRangeSpec } from '../../../shared/cairnly-file-url.js';
import {
  sshExecSafeAsync,
  sshExecWithBinaryInput,
  sshSpawnStream,
  type SSHOpts,
} from '../../ssh/bootstrap.js';
import { FsIsDirectoryError, FsNotFoundError, FsOutsideRootError } from './errors.js';
import { classifyByExtension, mimeForPath } from './mime.js';
import type { FileSystemProvider, FileSystemReadResult } from './provider.js';
import { DEFAULT_PREVIEW_MAX_BYTES } from './preview.js';
import {
  assertWorkspaceFileWriteSize,
  isWorkspaceFileRevision,
  workspaceFileWriteBuffer,
} from './revision.js';

const DEFAULT_CHILD_LIMIT = 5_000;
const SSH_FS_TIMEOUT_MS = 15_000;

type RemoteLaunchInfo = {
  host: string;
  user?: string;
  port?: number;
  configAlias?: string;
};

export function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildOpenSshJsonCommand(script: string, args: string[]): string {
  return ['"${CAIRNLY_SSH_SESSION_PYTHON:-python3}"', '-c', quotePosix(script), ...args.map(quotePosix)].join(' ');
}

function parseJsonPayload<T>(payload: string): T {
  try {
    return JSON.parse(payload) as T;
  } catch (error) {
    throw new Error(`Remote filesystem command returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const COMMON_PY = String.raw`
import json, os, sys

def fail(message):
    print(json.dumps({"ok": False, "error": message}))
    raise SystemExit(0)

def resolve_target(root_arg, path_arg):
    root = None if root_arg == "" else os.path.realpath(os.path.expanduser(root_arg))
    raw = path_arg if root is not None else (path_arg or "~")
    if root is not None:
        if raw in ("", "."):
            target = root
        elif raw.startswith("~") or os.path.isabs(raw):
            target = os.path.realpath(os.path.expanduser(raw))
        else:
            target = os.path.realpath(os.path.join(root, raw))
        try:
            if os.path.commonpath([root, target]) != root:
                fail("Path is outside the workspace root")
        except ValueError:
            fail("Path is outside the workspace root")
    else:
        target = os.path.realpath(os.path.expanduser(raw))
    return root, target

def public_path(root, target):
    if root is None:
        return target
    rel = os.path.relpath(target, root)
    return "" if rel == "." else rel.replace(os.sep, "/")

`;

const LIST_SCRIPT = `${COMMON_PY}
root, target = resolve_target(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "")
include_hidden = (sys.argv[3] == "1")
directories_only = (sys.argv[4] == "1")
limit = int(sys.argv[5])
if not os.path.isdir(target):
    print(json.dumps({"ok": True, "root": root, "path": public_path(root, target), "parent": None, "entries": [], "truncated": False}))
    raise SystemExit(0)
entries = []
truncated = False
try:
    names = sorted(os.listdir(target), key=lambda name: (not os.path.isdir(os.path.join(target, name)), name.lower()))
except Exception as exc:
    fail(str(exc))
for name in names:
    if not include_hidden and name.startswith("."):
        continue
    full = os.path.join(target, name)
    try:
        is_dir = os.path.isdir(full)
        if directories_only and not is_dir:
            continue
        st = os.stat(full)
    except Exception:
        continue
    entries.append({
        "name": name,
        "path": public_path(root, full),
        "kind": "directory" if is_dir else "file",
        "sizeBytes": st.st_size,
        "mtimeMs": int(st.st_mtime * 1000),
        "hidden": name.startswith("."),
    })
    if len(entries) >= limit:
        truncated = True
        break
parent = None
if root is None:
    parent = None if target == "/" else os.path.dirname(target)
elif target != root:
    parent = public_path(root, os.path.dirname(target))
print(json.dumps({"ok": True, "root": root, "path": public_path(root, target), "parent": parent, "entries": entries, "truncated": truncated}))
`;

const CREATE_FOLDER_SCRIPT = `${COMMON_PY}
root, parent = resolve_target(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "")
name = (sys.argv[3] if len(sys.argv) > 3 else "").strip()
if not name:
    fail("Folder name is required.")
if name in (".", "..") or "/" in name or "\\\\" in name or "\\x00" in name:
    fail("Folder name cannot contain path separators.")
if not os.path.isdir(parent):
    fail("Parent path is not a folder.")
target = os.path.join(parent, name)
try:
    os.mkdir(target)
    st = os.stat(target)
except Exception as exc:
    fail(str(exc))
print(json.dumps({
    "ok": True,
    "root": root,
    "entry": {
        "name": name,
        "path": public_path(root, target),
        "kind": "directory",
        "sizeBytes": st.st_size,
        "mtimeMs": int(st.st_mtime * 1000),
        "hidden": name.startswith("."),
    },
}))
`;

const PREVIEW_SCRIPT = `${COMMON_PY}
import hashlib
root, target = resolve_target(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "")
max_bytes = int(sys.argv[3])
display = public_path(root, target)
try:
    st = os.stat(target)
except Exception as exc:
    print(json.dumps({"ok": True, "path": display, "kind": "missing", "error": str(exc)}))
    raise SystemExit(0)
if os.path.isdir(target):
    print(json.dumps({"ok": True, "path": display, "kind": "directory", "sizeBytes": st.st_size}))
    raise SystemExit(0)
if st.st_size > max_bytes:
    print(json.dumps({"ok": True, "path": display, "kind": "large", "sizeBytes": st.st_size, "truncated": True}))
    raise SystemExit(0)
try:
    with open(target, "rb") as handle:
        data = handle.read(max_bytes + 1)
except Exception as exc:
    fail(str(exc))
if b"\\x00" in data[:4096]:
    print(json.dumps({"ok": True, "path": display, "kind": "binary", "sizeBytes": st.st_size}))
    raise SystemExit(0)
content = data.decode("utf-8", errors="replace")
revision = "sha256:" + hashlib.sha256(data).hexdigest()
print(json.dumps({"ok": True, "path": display, "kind": "text", "content": content, "revision": revision, "sizeBytes": st.st_size, "truncated": False}))
`;

const WRITE_SCRIPT = `${COMMON_PY}
import hashlib, stat, tempfile
root, target = resolve_target(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "")
expected_revision = sys.argv[3] if len(sys.argv) > 3 else ""
display = public_path(root, target)
if root is None:
    fail("Cannot write without a workspace root")
try:
    current_stat = os.stat(target)
    if not stat.S_ISREG(current_stat.st_mode):
        fail("Not a file")
    with open(target, "rb") as handle:
        current = handle.read()
except Exception as exc:
    fail(str(exc))
current_revision = "sha256:" + hashlib.sha256(current).hexdigest()
if current_revision != expected_revision:
    print(json.dumps({"ok": True, "status": "conflict", "path": display, "currentRevision": current_revision}))
    raise SystemExit(0)

next_content = sys.stdin.buffer.read()
parent = os.path.dirname(target)
fd, temp_path = tempfile.mkstemp(prefix=".cairnly-save-", dir=parent)
try:
    with os.fdopen(fd, "wb") as handle:
        handle.write(next_content)
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(temp_path, stat.S_IMODE(current_stat.st_mode))
    with open(target, "rb") as handle:
        latest_revision = "sha256:" + hashlib.sha256(handle.read()).hexdigest()
    if latest_revision != expected_revision:
        print(json.dumps({"ok": True, "status": "conflict", "path": display, "currentRevision": latest_revision}))
        raise SystemExit(0)
    os.replace(temp_path, target)
    try:
        directory_fd = os.open(parent, os.O_RDONLY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    except Exception:
        pass
finally:
    try:
        os.unlink(temp_path)
    except FileNotFoundError:
        pass

saved_stat = os.stat(target)
revision = "sha256:" + hashlib.sha256(next_content).hexdigest()
print(json.dumps({
    "ok": True,
    "status": "saved",
    "path": display,
    "revision": revision,
    "sizeBytes": saved_stat.st_size,
    "mtimeMs": int(saved_stat.st_mtime * 1000),
}))
`;

const RESOLVE_SCRIPT = `${COMMON_PY}
root, target = resolve_target(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "")
print(json.dumps({"ok": True, "root": root, "path": public_path(root, target), "target": target}))
`;

// Sandbox-resolve + stat in one round-trip — feeds openReadStream (size +
// absolute path to cat) and media previewFile (size, no byte read).
const STAT_SCRIPT = `${COMMON_PY}
root, target = resolve_target(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "")
display = public_path(root, target)
try:
    st = os.stat(target)
except Exception:
    print(json.dumps({"ok": True, "path": display, "kind": "missing", "target": target}))
    raise SystemExit(0)
kind = "directory" if os.path.isdir(target) else "file"
print(json.dumps({"ok": True, "path": display, "kind": kind, "sizeBytes": st.st_size, "target": target}))
`;

type RemoteStat = {
  path: string;
  kind: 'file' | 'directory' | 'missing';
  sizeBytes?: number;
  target: string;
};

type RemoteOk<T> = T & { ok: true };
type RemoteError = { ok: false; error: string };

function ensureOk<T>(payload: RemoteOk<T> | RemoteError): T {
  if (!payload.ok) throw new Error(payload.error);
  const { ok: _ok, ...rest } = payload;
  return rest as T;
}

export class OpenSshFileSystemProvider implements FileSystemProvider {
  readonly root: string | null;

  constructor(
    private readonly sshOpts: SSHOpts,
    root?: string | null,
    private readonly launchInfo?: RemoteLaunchInfo,
  ) {
    this.root = root ?? null;
  }

  private async runJson<T>(script: string, args: string[], timeoutMs = SSH_FS_TIMEOUT_MS): Promise<T> {
    return await this.runJsonCommand<T>(buildOpenSshJsonCommand(script, args), timeoutMs);
  }

  private async runJsonCommand<T>(command: string, timeoutMs = SSH_FS_TIMEOUT_MS): Promise<T> {
    const result = await sshExecSafeAsync(this.sshOpts, command, timeoutMs);
    if (!result.ok) {
      throw new Error(result.stderr || result.stdout || 'Remote filesystem command failed');
    }
    return ensureOk(parseJsonPayload<RemoteOk<T> | RemoteError>(result.stdout));
  }

  async createFolder(request: WorkspaceFileCreateFolderRequest): Promise<WorkspaceFileCreateFolderResult> {
    const payload = await this.runJson<Omit<WorkspaceFileCreateFolderResult, 'scope'>>(CREATE_FOLDER_SCRIPT, [
      this.root ?? '',
      request.parentPath,
      request.name,
    ]);
    return { ...payload, scope: request.scope };
  }

  async listChildren(request: WorkspaceFileListRequest): Promise<WorkspaceFileListResult> {
    const payload = await this.runJson<Omit<WorkspaceFileListResult, 'scope'>>(LIST_SCRIPT, [
      this.root ?? '',
      request.path ?? '',
      request.includeHidden ? '1' : '0',
      request.directoriesOnly ? '1' : '0',
      String(request.limit ?? DEFAULT_CHILD_LIMIT),
    ]);
    return { ...payload, scope: request.scope };
  }

  async indexWorkspace(_request: WorkspaceFileIndexRequest): Promise<WorkspaceFileIndexResult> {
    throw new Error('Workspace indexing is owned by Runtime.');
  }

  async previewFile(request: WorkspaceFilePreviewRequest): Promise<WorkspaceFilePreviewResult> {
    // Media is classified by extension (JS side, single source of truth) and
    // served via cairnly-file://; only stat it remotely, never read bytes.
    const media = classifyByExtension(request.path);
    if (media && media.kind !== 'markdown') {
      const info = await this.runJson<RemoteStat>(STAT_SCRIPT, [this.root ?? '', request.path]);
      if (info.kind === 'missing') return { path: info.path, kind: 'missing' };
      if (info.kind === 'directory') return { path: info.path, kind: 'directory', sizeBytes: info.sizeBytes };
      return { path: info.path, kind: media.kind, mime: media.mime, sizeBytes: info.sizeBytes };
    }
    const result = await this.runJson<WorkspaceFilePreviewResult>(PREVIEW_SCRIPT, [
      this.root ?? '',
      request.path,
      String(request.maxBytes ?? DEFAULT_PREVIEW_MAX_BYTES),
    ]);
    if (media?.kind === 'markdown' && result.kind === 'text') {
      return { ...result, kind: 'markdown', mime: media.mime };
    }
    return result;
  }

  async writeFile(request: WorkspaceFileWriteRequest): Promise<WorkspaceFileWriteResult> {
    if (!this.root) throw new FsOutsideRootError('Cannot write without a workspace root');
    if (!isWorkspaceFileRevision(request.expectedRevision)) {
      throw new Error('A valid expected file revision is required.');
    }
    assertWorkspaceFileWriteSize(request);
    const command = buildOpenSshJsonCommand(WRITE_SCRIPT, [
      this.root,
      request.path,
      request.expectedRevision,
    ]);
    const result = await sshExecWithBinaryInput(
      this.sshOpts,
      command,
      workspaceFileWriteBuffer(request),
    );
    if (!result.ok) {
      throw new Error(result.stderr || result.stdout || 'Remote filesystem write failed');
    }
    return ensureOk(parseJsonPayload<RemoteOk<WorkspaceFileWriteResult> | RemoteError>(result.stdout));
  }

  async openReadStream(
    request: WorkspaceFileResolveRequest,
    _range?: ByteRangeSpec,
  ): Promise<FileSystemReadResult> {
    // Resolve (sandbox guard via resolve_target) + stat in one round-trip; the
    // returned target is the sandbox-checked absolute remote path.
    let info: RemoteStat;
    try {
      info = await this.runJson<RemoteStat>(STAT_SCRIPT, [this.root ?? '', request.path]);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/outside the workspace root/i.test(message)) throw new FsOutsideRootError(message);
      throw error;
    }
    if (info.kind === 'missing') throw new FsNotFoundError(`File not found: ${request.path}`);
    if (info.kind === 'directory') throw new FsIsDirectoryError(`Not a file: ${request.path}`);

    const size = info.sizeBytes ?? 0;
    // Phase 1: stream the whole file; SSH range support is deferred.
    const { stream } = sshSpawnStream(this.sshOpts, `cat -- ${quotePosix(info.target)}`);
    return {
      stream,
      size,
      mime: mimeForPath(request.path),
      acceptRanges: false,
      rangeApplied: false,
      start: 0,
      end: size > 0 ? size - 1 : 0,
    };
  }

  async resolvePath(request: WorkspaceFileResolveRequest): Promise<WorkspaceFileResolveResult> {
    const payload = await this.runJson<{ root: string | null; path: string; target: string }>(RESOLVE_SCRIPT, [
      this.root ?? '',
      request.path,
    ]);
    return {
      path: payload.path,
      root: payload.root,
      canReveal: false,
      target: {
        kind: 'ssh',
        host: this.launchInfo?.host ?? this.sshOpts.host,
        user: this.launchInfo?.user ?? this.sshOpts.user,
        port: this.launchInfo?.port ?? this.sshOpts.sshPort,
        configAlias: this.launchInfo?.configAlias ?? this.sshOpts.configAlias,
        remotePath: payload.target,
      },
    };
  }
}
