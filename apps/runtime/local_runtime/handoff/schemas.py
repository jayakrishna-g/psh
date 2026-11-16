"""Hand-off API schemas."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

from local_runtime.schemas.chat import ChatSummary

HandoffFilesMode = Literal["create", "update"]

_PROJECT_ID = r"^hp_[0-9a-f]{16}$"


class HandoffProjectGit(BaseModel):
    branch: str | None = None
    head: str | None = None
    dirty: bool = False
    #: Parentless commits of ``HEAD``; two checkouts of one project share one.
    root_commits: list[str] = Field(default_factory=list)


class HandoffProjectInfo(BaseModel):
    """A workspace folder's hand-off identity on its source host."""

    project_id: str
    name: str
    path: str
    hostname: str
    git: HandoffProjectGit | None = None


class HandoffPlanRequest(BaseModel):
    project_id: str = Field(pattern=_PROJECT_ID)
    name: str = Field(min_length=1, max_length=255)
    #: ``None`` when the source is not a Git checkout.
    root_commits: list[str] | None = Field(default=None, max_length=50)


class HandoffPlan(BaseModel):
    """Where the target keeps an incoming project, chosen by the target."""

    project_id: str
    path: str
    mode: HandoffFilesMode
    #: The project returns to the folder it started from on this host.
    origin: bool
    hostname: str
    #: Commits the destination checkout already has; the source leaves their
    #: history out of the bundle it sends.
    known_commits: list[str] = Field(default_factory=list)


class HandoffFilesExportRequest(BaseModel):
    mode: HandoffFilesMode = "create"
    include_ignored: bool = False
    #: Destination commits for ``update`` mode; ignored when creating.
    known_commits: list[str] = Field(default_factory=list, max_length=5000)


class HandoffFilesResult(BaseModel):
    workspace_root: str
    mode: HandoffFilesMode
    files: int
    deleted: int = 0
    branch: str | None = None
    head: str | None = None
    #: Where destination work the hand-off replaced is kept: Git refs for a
    #: checkout, a backup folder for a plain folder.
    backups: list[str] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)


class ChatHandoffCompleteRequest(BaseModel):
    target_space: str | None = Field(default=None, max_length=200)
    target_host: str | None = Field(default=None, max_length=255)
    target_workspace_root: str = Field(min_length=1, max_length=4096)
    target_chat_id: str = Field(min_length=1, max_length=128)
    archive: bool = True
    #: The revision the export reported; a Chat that changed since is kept.
    expected_revision: str | None = Field(default=None, max_length=128)


class ChatHandoffCompleteResult(BaseModel):
    chat_id: str
    archived: bool


class ChatHandoffImportResult(BaseModel):
    chat: ChatSummary
    warnings: list[str] = Field(default_factory=list)
