"""Validated request bodies for Runtime Git operations."""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

FilePath = Annotated[str, Field(min_length=1, max_length=16_384)]


Ref = Annotated[str, Field(min_length=1, max_length=255)]


class RequestModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class FilesRequest(RequestModel):
    files: list[FilePath] = Field(max_length=5000)


class DiscardFile(RequestModel):
    path: FilePath
    status: Literal["M", "A", "D", "R", "U", "?"]


class DiscardRequest(RequestModel):
    files: list[DiscardFile] = Field(max_length=5000)
    area: Literal["all", "unstaged"] = "all"


class HunkRequest(RequestModel):
    patch: str = Field(min_length=1, max_length=5 * 1024 * 1024)
    reverse: bool = False


class CommitRequest(RequestModel):
    message: str = Field(min_length=1, max_length=100_000)
    files: list[FilePath] | None = Field(default=None, max_length=5000)
    all: bool = False


class BranchRequest(RequestModel):
    branch: Ref


class CreateBranchRequest(BranchRequest):
    baseRef: Ref = "HEAD"
    checkout: bool = False


class PushRequest(RequestModel):
    remote: Ref = "origin"
    branch: Ref | None = None
    setUpstream: bool = False


class FetchRequest(RequestModel):
    remote: Ref = "origin"


class CatalogRequest(RequestModel):
    workspaceIds: list[str] | None = Field(default=None, max_length=1000)


class CloneRequest(RequestModel):
    configuredGitlabUrl: str = Field(min_length=1, max_length=4096)
    cloneUrl: str = Field(min_length=1, max_length=4096)
    cloneRoot: FilePath
    projectPath: str = Field(min_length=1, max_length=4096)
    token: str = Field(min_length=1, max_length=16384, repr=False)


class MrCheckoutRequest(RequestModel):
    projectId: int = Field(gt=0, lt=2**53, strict=True)
    mrIid: int = Field(gt=0, lt=2**53, strict=True)
    cloneUrl: str = Field(min_length=1, max_length=4096)
    sourceBranch: Ref | None = None
    token: str | None = Field(default=None, min_length=1, max_length=16384, repr=False)
    legacyRoot: FilePath | None = None


class MrCheckoutListRequest(RequestModel):
    cloneUrl: str | None = Field(default=None, min_length=1, max_length=4096)
    legacyRoot: FilePath | None = None


class MrCheckoutRemoveRequest(RequestModel):
    checkoutId: str = Field(pattern=r"^[a-f0-9]{64}$")
    legacyRoot: FilePath | None = None


class WorktreeWorkspaceRequest(RequestModel):
    workspaceName: str = Field(min_length=1, max_length=500)
    branchName: Ref
    location: FilePath | None = None
    baseRef: Ref | None = None
    allowExistingBranch: bool = False
    fetchRemote: Ref | None = None


class WorktreeCreateRequest(RequestModel):
    path: FilePath
    branchName: Ref | None = None
    baseRef: Ref = "HEAD"
    lock: bool = False
    lockReason: str | None = Field(default=None, max_length=500)


class WorktreeRemoveRequest(RequestModel):
    path: FilePath
    force: bool = False


class ManagedWorktreeRequest(RequestModel):
    path: FilePath


class ManagedWorktreeRemoveRequest(RequestModel):
    path: FilePath
    # Remove changes and ignored files git would otherwise keep.
    force: bool = False
    # Stop agents working in projects in the worktree.
    stopAgents: bool = False


class _MergeRequestFields(RequestModel):
    description: str | None = Field(default=None, max_length=100_000)
    sourceBranch: Ref | None = None
    targetBranch: Ref | None = None
    draft: bool = True


class MergeRequestRequest(_MergeRequestFields):
    title: str = Field(min_length=1, max_length=1000)


class LegacyWorktreeRequest(RequestModel):
    sourceWorkspaceId: str = Field(min_length=1, max_length=500)
    sourceWorkspaceRoot: FilePath
    gitCommonDir: FilePath
    path: FilePath
    branch: str = Field(max_length=255)
    baseRef: str = Field(max_length=255)


class ShipMergeRequest(_MergeRequestFields):
    # Ship fills a missing title in from the commit.
    title: str | None = Field(default=None, max_length=1000)


class ShipRequest(RequestModel):
    action: Literal["commit", "push", "commit_push", "create_mr", "commit_push_mr"]
    commitMessage: str | None = Field(default=None, max_length=100_000)
    files: list[FilePath] | None = Field(default=None, max_length=5000)
    all: bool | None = None
    push: PushRequest | None = None
    mergeRequest: ShipMergeRequest | None = None
