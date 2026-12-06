"""Share an artifact to the web client as a read-only link.

The runtime uploads the artifact as a zip, the way a static site is packed: a
``manifest.json`` (``cairnly.artifact-share/v1``: kind, title, the entry file,
where it came from), the file, and its ``assets/`` folder. The web-client BFF
(``/api/artifact-shares``) stores it in OSS and serves it at
``/share/artifact/<id>``, handing renderers the file with its assets as
``data:`` URLs. Each artifact has one link; sharing again republishes it as it
is now behind it. Transport, auth and error handling are the chat-share
client's (:class:`ShareServiceClient`).
"""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Any, Literal

from local_runtime.auth.facade import AuthFacade
from local_runtime.chat.share import ShareServiceClient
from local_runtime.harness.capabilities.artifact.bundle import artifact_zip
from local_runtime.persistence.artifact.artifact_store import (
    ArtifactFile,
    ArtifactRecord,
    asset_media_type,
    share_key,
)
from local_runtime.schemas.artifact import (
    ArtifactShare,
    PublicArtifact,
    PublicArtifactDetail,
    PublicArtifactPage,
)

ARTIFACT_SHARE_SCHEMA = "cairnly.artifact-share/v1"
_DATA_URL_PREFIX = "data:"


def source_chat_id(record: ArtifactRecord) -> str:
    """The chat id the web client keys the artifact's link by (one per owner, source, artifact).

    Artifacts outlive their chats, so this is what the record says made it
    (frozen when it moves to another chat), not whether that chat still exists.
    """
    return share_key(record)


def build_artifact_payload(
    artifact: ArtifactFile,
    assets: dict[str, bytes] | None = None,
    *,
    exported_at: datetime | None = None,
) -> bytes:
    """The artifact as it is now, with its assets, as the upload zip.

    Artifacts are plain files without version history, so ``version`` is
    always 1; the share's ``updated_at`` says when it was last published.
    """

    record = artifact.record
    manifest = {
        "schema": ARTIFACT_SHARE_SCHEMA,
        "kind": record.kind,
        "title": record.title,
        "version": 1,
        "entry": artifact.path.name,
        "report": record.report,
        "source": {
            "client": "desktop",
            "chat_id": source_chat_id(record),
            "artifact_id": record.artifact_id,
        },
        "exported_at": (exported_at or datetime.now(UTC)).isoformat(),
    }
    return artifact_zip(
        artifact,
        assets or {},
        manifest=json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"),
    )


def shared_asset_urls(document: Any) -> dict[str, str]:
    """A shared artifact's assets as the BFF hands them over: ``data:`` URLs by asset path."""
    assets = document.get("assets") if isinstance(document, dict) else None
    if not isinstance(assets, dict):
        return {}
    return {
        path: url
        for path, url in assets.items()
        if isinstance(path, str)
        and isinstance(url, str)
        and asset_media_type(path) is not None
        and url.startswith(_DATA_URL_PREFIX)
    }


class ArtifactShareClient(ShareServiceClient):
    """Artifact shares: ``/api/artifact-shares``, uploaded as a ``cairnly.artifact-share/v1`` zip."""

    def __init__(self, *, web_client_url: str | None, auth: AuthFacade) -> None:
        super().__init__(
            web_client_url=web_client_url,
            auth=auth,
            resource="artifact-shares",
            code_prefix="artifact_share",
        )

    async def publish(self, payload: bytes, *, visibility: str | None = None) -> ArtifactShare:
        """Upload the zip; ``visibility`` picks who may find the link (omitted: keep the share's)."""
        return self._share(
            await self.publish_body(
                payload,
                content_type="application/zip",
                compress=False,
                params={"visibility": visibility} if visibility else None,
            )
        )

    async def find(self, *, chat_id: str, artifact_id: str) -> ArtifactShare | None:
        view = await self.find_view({"chat_id": chat_id, "artifact_id": artifact_id})
        return self._share(view) if view is not None else None

    async def set_visibility(self, share_id: str, visibility: str) -> ArtifactShare:
        return self._share(
            await self.request_json("PATCH", f"/{share_id}", json={"visibility": visibility})
        )

    async def vote(self, share_id: str, value: int) -> PublicArtifact:
        """Like (1), dislike (-1) or clear (0) the user's vote on a public share."""
        return self._public(await self.request_json("PUT", f"/{share_id}/vote", json={"value": value}))

    async def record_fork(self, share_id: str) -> None:
        """Tell the web client the user copied the share (it counts each person once)."""
        await self.request_json("POST", f"/{share_id}/fork")

    async def list_public(self, *, kind: str | None, limit: int, offset: int) -> PublicArtifactPage:
        params: dict[str, Any] = {"limit": limit, "offset": offset}
        if kind:
            params["kind"] = kind
        page = await self.request_json("GET", "/public", params=params)
        return PublicArtifactPage(
            items=[self._public(view) for view in page.get("items", [])],
            has_more=bool(page.get("has_more", False)),
        )

    async def shared_detail(self, share_id: str) -> PublicArtifactDetail:
        """Any share the user has the id of: its metadata, content and assets."""
        view = await self.request_json("GET", f"/{share_id}")
        document = await self.request_json("GET", f"/{share_id}/content")
        content = document.get("content") if isinstance(document, dict) else None
        if not isinstance(content, str):
            raise self._error(
                status_code=502, reason="failed", message="This shared artifact is unreadable."
            )
        return PublicArtifactDetail(
            **self._public(view).model_dump(), content=content, assets=shared_asset_urls(document)
        )

    def _public(self, view: dict[str, Any]) -> PublicArtifact:
        return PublicArtifact(
            share_id=view["share_id"],
            url=self.link(view),
            title=view["title"],
            kind=view["kind"],
            version=view["version"],
            owner_name=view.get("owner_name"),
            is_owner=bool(view.get("is_owner", False)),
            created_at=view["created_at"],
            updated_at=view["updated_at"],
            expires_at=view.get("expires_at"),
            report=view.get("report") is True,
            visibility=view.get("visibility") or "link",
            **_reactions(view),
            my_vote=_vote_of(view),
        )

    def _share(self, view: dict[str, Any]) -> ArtifactShare:
        return ArtifactShare(
            share_id=view["share_id"],
            url=self.link(view),
            title=view["title"],
            kind=view["kind"],
            version=view["version"],
            created_at=view["created_at"],
            updated_at=view["updated_at"],
            expires_at=view.get("expires_at"),
            expired=bool(view.get("expired", False)),
            visibility=view.get("visibility") or "link",
            **_reactions(view),
        )


def _count(value: Any) -> int:
    return value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else 0


def _reactions(view: dict[str, Any]) -> dict[str, int]:
    return {name: _count(view.get(name)) for name in ("likes", "dislikes", "forks")}


def _vote_of(view: dict[str, Any]) -> Literal[-1, 0, 1]:
    vote = view.get("my_vote")
    return vote if vote == -1 or vote == 1 else 0
