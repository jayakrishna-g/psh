"""Authenticated, workspace-scoped filesystem API (contract version 1)."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Annotated, Any

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool
from starlette.responses import StreamingResponse

from local_runtime.deps import WorkspaceStoreDep
from local_runtime.filesystem.service import (
    DEFAULT_PREVIEW_BYTES,
    MAX_INDEX_PATHS,
    MAX_WRITE_BYTES,
    WorkspaceFilesystem,
    mime_for,
)

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator

router = APIRouter(prefix="/api/workspaces/{workspace_id}/filesystem", tags=["filesystem"])


def _perform[**P, T](operation: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T:
    try:
        return operation(*args, **kwargs)
    except FileNotFoundError as exc:
        raise HTTPException(404, "File or folder not found") from exc
    except PermissionError as exc:
        raise HTTPException(403, "Permission denied") from exc
    except FileExistsError as exc:
        raise HTTPException(409, "A file or folder with this name already exists") from exc
    except (IsADirectoryError, NotADirectoryError, ValueError) as exc:
        raise HTTPException(400, "Invalid file or folder") from exc


async def get_filesystem(workspace_id: str, store: WorkspaceStoreDep) -> WorkspaceFilesystem:
    try:
        row = await store.get(workspace_id)
    except KeyError as exc:
        raise HTTPException(404, "Workspace not found") from exc
    return await run_in_threadpool(lambda: _perform(WorkspaceFilesystem, row.workspace_root))


FilesystemDep = Annotated[WorkspaceFilesystem, Depends(get_filesystem)]
RelativePath = Annotated[str, Query(max_length=16_384)]


@router.get("/capabilities")
def capabilities(fs: FilesystemDep) -> dict[str, Any]:
    return {"version": 1, "maxWriteBytes": MAX_WRITE_BYTES, "ranges": True, "revision": "sha256"}


@router.get("/children")
def list_children(
    fs: FilesystemDep, path: RelativePath = "",
    includeHidden: bool = False, directoriesOnly: bool = False,
    limit: int = Query(2_000, ge=1, le=MAX_INDEX_PATHS),
) -> dict[str, Any]:
    return _perform(fs.list_children, path, includeHidden, directoriesOnly, limit)


@router.get("/index")
def index_workspace(
    fs: FilesystemDep, includeHidden: bool = False,
    limit: int = Query(MAX_INDEX_PATHS, ge=1, le=MAX_INDEX_PATHS),
) -> dict[str, Any]:
    return _perform(fs.index, includeHidden, limit)


@router.get("/search")
def search_content(
    fs: FilesystemDep, query: str = Query(min_length=1, max_length=512),
    caseSensitive: bool = False, wholeWord: bool = False,
    limit: int = Query(1000, ge=1, le=1000),
) -> dict[str, Any]:
    return _perform(fs.search, query, caseSensitive, wholeWord, limit)


@router.get("/preview")
def preview_file(
    fs: FilesystemDep, path: RelativePath,
    maxBytes: int = Query(DEFAULT_PREVIEW_BYTES, ge=1, le=MAX_WRITE_BYTES),
) -> dict[str, Any]:
    return _perform(fs.preview, path, maxBytes)


class CreateFolderRequest(BaseModel):
    parentPath: str = Field(default="", max_length=16_384)
    name: str = Field(min_length=1, max_length=255)


@router.post("/directories", status_code=201)
def create_folder(fs: FilesystemDep, body: CreateFolderRequest) -> dict[str, Any]:
    return _perform(fs.create_folder, body.parentPath, body.name)


@router.get("/resolve")
def resolve_path(fs: FilesystemDep, path: RelativePath) -> dict[str, str]:
    target = _perform(fs.resolve, path)
    return {"root": str(fs.root), "path": path, "absolutePath": str(target)}


@router.put("/content")
async def write_file(
    request: Request, fs: FilesystemDep, path: RelativePath,
    expected_revision: Annotated[str, Header(alias="X-Cairnly-File-Revision", max_length=80)],
) -> dict[str, Any]:
    # Bound the incoming stream as well as the eventual write; don't decode JSON
    # or base64 for binary editors, and never buffer unbounded request bodies.
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > MAX_WRITE_BYTES:
            raise HTTPException(413, "File exceeds the 5 MiB editing limit")
        data.extend(chunk)
    return await run_in_threadpool(lambda: _perform(fs.write, path, expected_revision, bytes(data)))


@router.get("/content")
def read_content(
    fs: FilesystemDep, path: RelativePath,
    range_header: Annotated[str | None, Header(alias="Range")] = None,
) -> StreamingResponse:
    opened = fs.open_file(path)
    handle = _perform(opened.__enter__)
    try:
        handle.seek(0, 2)
        size = handle.tell()
        start, end = 0, size - 1
        partial = range_header is not None
        if range_header is not None:
            # Bound integers before parsing; oversized Range values must return
            # 416 instead of raising Python's integer-conversion limit error.
            match = re.fullmatch(r"bytes=([0-9]{0,20})-([0-9]{0,20})", range_header)
            invalid = HTTPException(416, {"code": "range_not_satisfiable", "message": "Range not satisfiable", "size": size}, headers={"Content-Range": f"bytes */{size}"})
            if not match or not size:
                raise invalid
            left, right = match.groups()
            if left:
                start, end = int(left), min(int(right), size - 1) if right else size - 1
            elif right and int(right) > 0:
                start = max(0, size - int(right))
            else:
                raise invalid
            if start > end or start >= size:
                raise invalid
        handle.seek(start)
        length = max(0, end - start + 1)
        headers = {"Accept-Ranges": "bytes", "Content-Length": str(length), "Cache-Control": "no-store"}
        if partial:
            headers["Content-Range"] = f"bytes {start}-{end}/{size}"

        def close() -> None:
            opened.__exit__(None, None, None)

        def chunks() -> Iterator[bytes]:
            remaining = length
            try:
                while remaining:
                    chunk = handle.read(min(64 * 1024, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    yield chunk
            finally:
                close()

        return StreamingResponse(
            chunks(), status_code=206 if partial else 200, headers=headers,
            media_type=mime_for(path), background=BackgroundTask(close),
        )
    except BaseException:
        opened.__exit__(None, None, None)
        raise
