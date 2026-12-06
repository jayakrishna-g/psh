"""Artifact endpoints (``/api/artifacts``).

Artifacts belong to the user, not to a workspace: their files live in the
runtime data dir and outlive the workspace and chat that made them. These
routes list them (all, or those made in some workspaces), read one with its
file's current content, rename one or hand it to another chat, delete one, and
share it as a link (publish, look up, change visibility, delete). They also
proxy the public gallery every Cairnly user can browse, open a shared artifact by
its id, and copy one into the user's own artifacts to build on. The web client holds the
shares; these routes call it with the user's session so Desktop never holds a
hosted credential.
"""

from __future__ import annotations

import asyncio
import re
from typing import Annotated, Any
from urllib.parse import quote

import structlog
from fastapi import APIRouter, HTTPException, Path, Query, Response
from local_runtime.chat.share import ChatShareError, ensure_shareable
from local_runtime.deps import AuthFacadeDep, ChatRepositoryDep, SessionManagerDep, SettingsDep
from local_runtime.harness.capabilities.artifact.bundle import (
    artifact_zip,
    assets_from_data_urls,
    data_url,
)
from local_runtime.harness.capabilities.artifact.share import (
    ArtifactShareClient,
    build_artifact_payload,
    source_chat_id,
)
from local_runtime.persistence.artifact.artifact_store import (
    ArtifactError,
    ArtifactFile,
    ArtifactShareState,
    ArtifactSource,
    ArtifactStore,
)
from local_runtime.schemas.artifact import (
    ArtifactAssetList,
    ArtifactAssetView,
    ArtifactCloneRequest,
    ArtifactDetail,
    ArtifactForkRequest,
    ArtifactLibraryItem,
    ArtifactShare,
    ArtifactShareRequest,
    ArtifactShareStatus,
    ArtifactSourceView,
    ArtifactSummary,
    ArtifactUpdateRequest,
    ArtifactVisibilityRequest,
    ArtifactVoteRequest,
    PublicArtifact,
    PublicArtifactDetail,
    PublicArtifactPage,
)
from local_runtime.schemas.artifact import ArtifactShareState as ArtifactShareStateView

logger = structlog.get_logger(__name__)

router = APIRouter(prefix="/api/artifacts", tags=["artifacts"])

ArtifactId = Annotated[str, Path(pattern=r"^art_[0-9a-f]{10}$")]


def _store(manager: Any) -> ArtifactStore:
    """Artifacts live in the runtime data dir, beside the workspaces' chats."""
    return ArtifactStore(manager.chat_meta_store.data_root)


async def _require(manager: Any, artifact_id: str, *, with_content: bool = False) -> ArtifactFile:
    found = await asyncio.to_thread(_store(manager).get, artifact_id, with_content=with_content)
    if found is None:
        raise HTTPException(status_code=404, detail="Artifact not found")
    return found


def _missing(artifact: ArtifactFile) -> HTTPException:
    return HTTPException(
        status_code=404,
        detail={"code": "artifact_file_missing", "message": f"{artifact.path} no longer exists."},
    )


def _invalid(exc: ArtifactError) -> HTTPException:
    return HTTPException(status_code=422, detail={"code": "artifact_invalid", "message": str(exc)})


def _ascii_name(name: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "-", name).strip("-") or "artifact"


def _summary(artifact: ArtifactFile) -> ArtifactSummary:
    record = artifact.record
    share = record.share
    source = record.source
    return ArtifactSummary(
        artifact_id=record.artifact_id,
        kind=record.kind,
        title=record.title,
        path=str(artifact.path),
        workspace_id=record.workspace_id,
        chat_id=record.chat_id,
        exists=artifact.exists,
        size_bytes=artifact.size_bytes,
        asset_count=artifact.asset_count,
        report=record.report,
        created_at=record.created_at,
        updated_at=artifact.updated_at,
        share=(
            ArtifactShareStateView(
                share_id=share.share_id,
                url=share.url,
                visibility="public" if share.visibility == "public" else "link",
            )
            if share is not None
            else None
        ),
        source=(
            ArtifactSourceView(
                title=source.title,
                share_id=source.share_id,
                artifact_id=source.artifact_id,
                owner_name=source.owner_name,
            )
            if source is not None
            else None
        ),
    )


def _share_client(settings: Any, auth: Any) -> ArtifactShareClient:
    return ArtifactShareClient(web_client_url=settings.web_client_bff_url, auth=auth)


def _share_error(exc: ChatShareError) -> HTTPException:
    return HTTPException(
        status_code=exc.status_code, detail={"code": exc.code, "message": exc.message}
    )


def _record_share(manager: Any, artifact_id: str, share: ArtifactShare | None) -> None:
    """Keep the artifact's local share state in step with what the web client said."""
    _store(manager).set_share(
        artifact_id,
        (
            ArtifactShareState(share_id=share.share_id, url=share.url, visibility=share.visibility)
            if share is not None
            else None
        ),
    )


async def _record_fork(client: ArtifactShareClient, share_id: str) -> None:
    """Tell the web client someone copied the share. The copy exists whatever it answers."""
    try:
        await client.record_fork(share_id)
    except ChatShareError as exc:
        logger.warning("Could not record the copy of a shared artifact", share_id=share_id, code=exc.code)


async def _remove_share(client: ArtifactShareClient, artifact: ArtifactFile) -> None:
    share = await client.find(
        chat_id=source_chat_id(artifact.record), artifact_id=artifact.record.artifact_id
    )
    if share is not None:
        await client.delete(share.share_id)


@router.get("", response_model=list[ArtifactLibraryItem], operation_id="list_artifacts")
async def list_artifacts(
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    workspace_id: Annotated[list[str] | None, Query()] = None,
    kind: Annotated[list[str] | None, Query()] = None,
    limit: Annotated[int, Query(ge=1, le=2000)] = 500,
) -> list[ArtifactLibraryItem]:
    """The user's artifacts, most recently changed first.

    Repeat ``workspace_id`` to keep to those made in some workspaces (the
    Artifacts panel asks for its own), and ``kind`` to keep to some kinds.
    """
    wanted = set(workspace_id or ())
    kinds = set(kind or ())
    found = [
        artifact
        for artifact in await asyncio.to_thread(_store(manager).list_artifacts)
        if (not wanted or artifact.record.workspace_id in wanted)
        and (not kinds or artifact.record.kind in kinds)
    ][:limit]
    titles: dict[str, str | None] = {}
    for chat_id in {a.record.chat_id for a in found if a.record.chat_id}:
        try:
            titles[chat_id] = getattr(await repo.get_chat(chat_id), "title", None)
        except Exception:
            titles[chat_id] = None
    return [
        ArtifactLibraryItem(
            **_summary(artifact).model_dump(),
            chat_title=titles.get(artifact.record.chat_id) if artifact.record.chat_id else None,
        )
        for artifact in found
    ]


@router.get("/public", response_model=PublicArtifactPage, operation_id="list_public_artifacts")
async def list_public_artifacts(
    auth: AuthFacadeDep,
    settings: SettingsDep,
    kind: str | None = None,
    limit: Annotated[int, Query(ge=1, le=200)] = 60,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> PublicArtifactPage:
    """Artifacts anyone made public, most popular first, for every signed-in Cairnly user."""
    try:
        return await _share_client(settings, auth).list_public(
            kind=kind, limit=limit, offset=offset
        )
    except ChatShareError as exc:
        raise _share_error(exc) from exc


@router.get(
    "/shared/{share_id}", response_model=PublicArtifactDetail, operation_id="get_shared_artifact"
)
async def get_shared_artifact(
    share_id: Annotated[str, Path(pattern=r"^[A-Za-z0-9_-]{16,64}$")],
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> PublicArtifactDetail:
    """A shared artifact by its share id (public, or any link the user was given), with its content."""
    try:
        return await _share_client(settings, auth).shared_detail(share_id)
    except ChatShareError as exc:
        raise _share_error(exc) from exc


@router.put(
    "/shared/{share_id}/vote", response_model=PublicArtifact, operation_id="vote_on_shared_artifact"
)
async def vote_on_shared_artifact(
    share_id: Annotated[str, Path(pattern=r"^[A-Za-z0-9_-]{16,64}$")],
    body: ArtifactVoteRequest,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> PublicArtifact:
    """Like (1), dislike (-1) or clear (0) the user's vote on a public artifact, with fresh counts back."""
    try:
        return await _share_client(settings, auth).vote(share_id, body.value)
    except ChatShareError as exc:
        raise _share_error(exc) from exc


@router.post(
    "/clone", response_model=ArtifactDetail, status_code=201, operation_id="clone_shared_artifact"
)
async def clone_shared_artifact(
    body: ArtifactCloneRequest,
    manager: SessionManagerDep,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> ArtifactDetail:
    """Copy a shared artifact (public, or a link the user has) into their own artifacts.

    The copy is an ordinary artifact the user can edit, share and delete; it
    remembers which share it came from. Given a workspace and chat, it goes
    straight to that chat to be reworked there.
    """
    client = _share_client(settings, auth)
    try:
        shared = await client.shared_detail(body.share_id)
    except ChatShareError as exc:
        raise _share_error(exc) from exc
    source = ArtifactSource(
        share_id=shared.share_id,
        title=shared.title,
        owner_name=None if shared.is_owner else shared.owner_name,
    )
    try:
        created = await asyncio.to_thread(
            _store(manager).create,
            workspace_id=body.workspace_id,
            chat_id=body.chat_id,
            kind=shared.kind,
            title=shared.title,
            content=shared.content,
            source=source,
            assets=assets_from_data_urls(shared.assets),
            report=shared.report,
        )
    except ArtifactError as exc:
        raise _invalid(exc) from exc
    await _record_fork(client, shared.share_id)
    return ArtifactDetail(**_summary(created).model_dump(), content=created.content or "")


@router.post(
    "/{artifact_id}/fork",
    response_model=ArtifactDetail,
    status_code=201,
    operation_id="fork_artifact",
)
async def fork_artifact(
    artifact_id: ArtifactId, body: ArtifactForkRequest, manager: SessionManagerDep
) -> ArtifactDetail:
    """Copy one of the user's artifacts to change without touching the original.

    The fork is an ordinary artifact with its own folder (the file and a copy
    of its assets); it remembers which artifact it came from, but not its web
    link. Given a workspace and chat, it
    goes straight to that chat to be reworked there.
    """
    original = await _require(manager, artifact_id, with_content=True)
    if not original.exists:
        raise _missing(original)
    store = _store(manager)
    assets = await asyncio.to_thread(store.read_assets, original.record)
    try:
        created = await asyncio.to_thread(
            store.create,
            workspace_id=body.workspace_id,
            chat_id=body.chat_id,
            kind=original.record.kind,
            title=body.title or original.record.title,
            content=original.content or "",
            source=ArtifactSource(title=original.record.title, artifact_id=artifact_id),
            assets=assets,
            report=original.record.report,
        )
    except ArtifactError as exc:
        raise _invalid(exc) from exc
    return ArtifactDetail(**_summary(created).model_dump(), content=created.content or "")


@router.get(
    "/{artifact_id}/assets", response_model=ArtifactAssetList, operation_id="list_artifact_assets"
)
async def list_artifact_assets(artifact_id: ArtifactId, manager: SessionManagerDep) -> ArtifactAssetList:
    """The artifact's assets (images and fonts in its ``assets/`` folder), each as a ``data:`` URL.

    What a page that shows the artifact needs: the sandbox it runs in cannot
    load files, so references to ``assets/…`` are pointed at these.
    """
    artifact = await _require(manager, artifact_id)
    store = _store(manager)

    def read() -> list[ArtifactAssetView]:
        return [
            ArtifactAssetView(
                path=asset.path,
                media_type=asset.media_type,
                size_bytes=asset.size_bytes,
                data_url=data_url(asset.media_type, data),
            )
            for asset in store.assets(artifact.record)
            if (data := store.read_asset(artifact.record, asset.path)) is not None
        ]

    return ArtifactAssetList(assets=await asyncio.to_thread(read))


@router.get("/{artifact_id}/archive", operation_id="download_artifact_archive")
async def download_artifact_archive(artifact_id: ArtifactId, manager: SessionManagerDep) -> Response:
    """The artifact as a zip: its folder (the file and ``assets/``), as it opens from disk."""
    artifact = await _require(manager, artifact_id, with_content=True)
    if not artifact.exists:
        raise _missing(artifact)
    store = _store(manager)
    folder = artifact.path.parent.name
    data = await asyncio.to_thread(
        lambda: artifact_zip(artifact, store.read_assets(artifact.record), folder=folder)
    )
    return Response(
        content=data,
        media_type="application/zip",
        # Folder names keep any script; the ASCII name is the fallback.
        headers={
            "Content-Disposition": (
                f'attachment; filename="{_ascii_name(folder)}.zip"; '
                f"filename*=UTF-8''{quote(folder)}.zip"
            )
        },
    )


@router.get("/{artifact_id}", response_model=ArtifactDetail, operation_id="get_artifact")
async def get_artifact(artifact_id: ArtifactId, manager: SessionManagerDep) -> ArtifactDetail:
    artifact = await _require(manager, artifact_id, with_content=True)
    if not artifact.exists:
        raise _missing(artifact)
    return ArtifactDetail(**_summary(artifact).model_dump(), content=artifact.content or "")


@router.patch("/{artifact_id}", response_model=ArtifactSummary, operation_id="update_artifact")
async def update_artifact(
    artifact_id: ArtifactId, body: ArtifactUpdateRequest, manager: SessionManagerDep
) -> ArtifactSummary:
    """Rename the artifact (its file keeps its name), and/or hand it to the chat that will
    work on it next, so that chat's workspace lists it. Its web link, if any, survives."""
    store = _store(manager)
    updated = await _require(manager, artifact_id)
    try:
        if body.title is not None:
            updated = await asyncio.to_thread(store.rename, artifact_id, body.title) or updated
    except ArtifactError as exc:
        raise _invalid(exc) from exc
    if body.workspace_id is not None and body.chat_id is not None:
        updated = (
            await asyncio.to_thread(
                store.assign, artifact_id, workspace_id=body.workspace_id, chat_id=body.chat_id
            )
            or updated
        )
    return _summary(updated)


@router.delete("/{artifact_id}", status_code=204, operation_id="delete_artifact")
async def delete_artifact(
    artifact_id: ArtifactId,
    manager: SessionManagerDep,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> Response:
    """Delete the artifact and its file. Its web link goes first, so none is left behind."""
    artifact = await _require(manager, artifact_id)
    if artifact.record.share is not None:
        try:
            await _remove_share(_share_client(settings, auth), artifact)
        except ChatShareError as exc:
            raise _share_error(exc) from exc
    await asyncio.to_thread(_store(manager).delete, artifact_id)
    return Response(status_code=204)


@router.get(
    "/{artifact_id}/share", response_model=ArtifactShareStatus, operation_id="get_artifact_share"
)
async def get_artifact_share(
    artifact_id: ArtifactId,
    manager: SessionManagerDep,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> ArtifactShareStatus:
    artifact = await _require(manager, artifact_id)
    try:
        share = await _share_client(settings, auth).find(
            chat_id=source_chat_id(artifact.record), artifact_id=artifact_id
        )
    except ChatShareError as exc:
        raise _share_error(exc) from exc
    _record_share(manager, artifact_id, share)
    return ArtifactShareStatus(share=share)


@router.post("/{artifact_id}/share", response_model=ArtifactShare, operation_id="share_artifact")
async def share_artifact(
    artifact_id: ArtifactId,
    repo: ChatRepositoryDep,
    manager: SessionManagerDep,
    auth: AuthFacadeDep,
    settings: SettingsDep,
    body: ArtifactShareRequest | None = None,
) -> ArtifactShare:
    """Publish the file as it is now; sharing again refreshes the same link.

    ``visibility`` picks who may find it: anyone with the link (``link``) or also
    everyone browsing the public gallery (``public``). Omitted, a new share is
    ``link`` and an existing one keeps its visibility.
    """
    artifact = await _require(manager, artifact_id, with_content=True)
    if not artifact.exists:
        raise _missing(artifact)
    try:
        if artifact.record.chat_id:
            try:
                chat = await repo.get_chat(artifact.record.chat_id)
            except Exception:
                chat = None
            if chat is not None:
                ensure_shareable(
                    chat, code_prefix="artifact_share", subject="Artifacts from incognito chats"
                )
        assets = await asyncio.to_thread(_store(manager).read_assets, artifact.record)
        share = await _share_client(settings, auth).publish(
            build_artifact_payload(artifact, assets),
            visibility=body.visibility if body is not None else None,
        )
    except ChatShareError as exc:
        raise _share_error(exc) from exc
    _record_share(manager, artifact_id, share)
    return share


@router.patch(
    "/{artifact_id}/share",
    response_model=ArtifactShare,
    operation_id="set_artifact_share_visibility",
)
async def set_artifact_share_visibility(
    artifact_id: ArtifactId,
    body: ArtifactVisibilityRequest,
    manager: SessionManagerDep,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> ArtifactShare:
    """List the shared artifact in the public gallery, or take it out again."""
    artifact = await _require(manager, artifact_id)
    client = _share_client(settings, auth)
    try:
        current = await client.find(
            chat_id=source_chat_id(artifact.record), artifact_id=artifact_id
        )
        if current is None:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "artifact_share_missing",
                    "message": "Create a link before making the artifact public.",
                },
            )
        share = await client.set_visibility(current.share_id, body.visibility)
    except ChatShareError as exc:
        raise _share_error(exc) from exc
    _record_share(manager, artifact_id, share)
    return share


@router.delete(
    "/{artifact_id}/share", response_model=ArtifactShareStatus, operation_id="delete_artifact_share"
)
async def delete_artifact_share(
    artifact_id: ArtifactId,
    manager: SessionManagerDep,
    auth: AuthFacadeDep,
    settings: SettingsDep,
) -> ArtifactShareStatus:
    artifact = await _require(manager, artifact_id)
    try:
        await _remove_share(_share_client(settings, auth), artifact)
    except ChatShareError as exc:
        raise _share_error(exc) from exc
    _record_share(manager, artifact_id, None)
    return ArtifactShareStatus(share=None)
