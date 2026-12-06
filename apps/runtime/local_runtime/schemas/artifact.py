"""Artifact API schemas."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, model_validator

# `link`: anyone with the link who is signed in to Cairnly can open it.
# `public`: also listed in the public gallery every Cairnly user can browse.
ArtifactVisibility = Literal["link", "public"]
# 1 likes a public artifact, -1 dislikes it, 0 is no vote (or one taken back).
ArtifactVote = Literal[-1, 0, 1]


class ArtifactShareState(BaseModel):
    """The artifact's web share as this runtime last saw it (no network needed)."""

    share_id: str
    url: str
    visibility: ArtifactVisibility = "link"


class ArtifactSourceView(BaseModel):
    """What a copy was made from, as it was when copied: someone's shared
    artifact, or one of the user's own (a fork)."""

    title: str
    # The share it was copied from; None for a fork.
    share_id: str | None = None
    # The artifact it was forked from; None for a copy of a share.
    artifact_id: str | None = None
    # Who shared it; None when it was the user's own.
    owner_name: str | None = None


class ArtifactSummary(BaseModel):
    """One artifact: a registered file in the runtime data dir's ``artifacts/`` folder."""

    artifact_id: str
    kind: str
    title: str
    # Absolute path of the file, on the runtime's machine.
    path: str
    # The workspace and chat working on it (the ones that made it, or the last
    # chat it was handed to); either may no longer exist.
    workspace_id: str | None = None
    chat_id: str | None = None
    # False when the file was deleted by hand.
    exists: bool = True
    size_bytes: int = 0
    created_at: datetime
    # The file's last modification time.
    updated_at: datetime
    share: ArtifactShareState | None = None
    # Set on a copy: of someone's shared artifact, or a fork of the user's own.
    source: ArtifactSourceView | None = None
    # Images and fonts in its ``assets/`` folder.
    asset_count: int = 0
    # An ``html`` artifact that is a report or document to read (listed with documents).
    report: bool = False


class ArtifactDetail(ArtifactSummary):
    """An artifact with the file's current content."""

    content: str


class ArtifactShare(BaseModel):
    """An artifact snapshot published to the web client at ``url``."""

    share_id: str
    url: str
    title: str
    kind: str
    version: int
    created_at: datetime
    updated_at: datetime
    expires_at: datetime | None = None
    expired: bool = False
    visibility: ArtifactVisibility = "link"
    # What people made of it, once it is public: reactions and how many copied it.
    likes: int = 0
    dislikes: int = 0
    forks: int = 0


class ArtifactShareStatus(BaseModel):
    share: ArtifactShare | None = None


class ArtifactShareRequest(BaseModel):
    """How to publish: who may find the link. Omitted, an existing share keeps its visibility."""

    visibility: ArtifactVisibility | None = None


class ArtifactVisibilityRequest(BaseModel):
    visibility: ArtifactVisibility


class ArtifactVoteRequest(BaseModel):
    value: ArtifactVote


class _ArtifactHome(BaseModel):
    """A workspace and chat, given together or not at all."""

    workspace_id: str | None = None
    chat_id: str | None = None

    @model_validator(mode="after")
    def _together(self) -> _ArtifactHome:
        if (self.workspace_id is None) != (self.chat_id is None):
            raise ValueError("workspace_id and chat_id go together")
        return self


class ArtifactCloneRequest(_ArtifactHome):
    """Copy a shared artifact into the user's artifacts, optionally straight into a chat."""

    share_id: str = Field(pattern=r"^[A-Za-z0-9_-]{16,64}$")


class ArtifactForkRequest(_ArtifactHome):
    """Fork one of the user's artifacts, optionally straight into a chat, under a new title."""

    title: str | None = Field(default=None, min_length=1, max_length=120)


class ArtifactUpdateRequest(_ArtifactHome):
    """Rename the artifact, and/or hand it to the chat that will work on it next."""

    title: str | None = Field(default=None, min_length=1, max_length=120)


class ArtifactLibraryItem(ArtifactSummary):
    """An artifact in the user's library, with the title of the chat that made it (if it still exists)."""

    chat_title: str | None = None


class PublicArtifact(BaseModel):
    """An artifact someone made public, as listed in the public gallery."""

    share_id: str
    url: str
    title: str
    kind: str
    version: int
    owner_name: str | None = None
    is_owner: bool = False
    created_at: datetime
    updated_at: datetime
    expires_at: datetime | None = None
    # An ``html`` artifact that is a report or document to read (listed with documents).
    report: bool = False
    # Only public artifacts are rated; one only reached by its link is not.
    visibility: ArtifactVisibility = "link"
    # What people made of it, and the signed-in user's own vote.
    likes: int = 0
    dislikes: int = 0
    forks: int = 0
    my_vote: ArtifactVote = 0


class PublicArtifactPage(BaseModel):
    items: list[PublicArtifact] = Field(default_factory=list)
    has_more: bool = False


class PublicArtifactDetail(PublicArtifact):
    content: str
    # Its assets as ``data:`` URLs, by the path it references them by (``assets/logo.png``).
    assets: dict[str, str] = Field(default_factory=dict)


class ArtifactAssetView(BaseModel):
    """An image or font in an artifact's ``assets/`` folder, with its content."""

    path: str
    media_type: str
    size_bytes: int
    data_url: str


class ArtifactAssetList(BaseModel):
    assets: list[ArtifactAssetView] = Field(default_factory=list)
