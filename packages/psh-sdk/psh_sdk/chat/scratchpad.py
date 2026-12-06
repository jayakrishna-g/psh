"""Canonical Scratchpad reference contracts shared across Python runtimes."""

from __future__ import annotations

import re
from enum import StrEnum
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Annotated, Literal, Self
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

SCRATCH_REF_ID_PATTERN = r"^ref_[A-Za-z0-9_-]{8,96}$"
SCRATCH_PROVIDER_ID_PATTERN = r"^[a-z][a-z0-9_-]{0,63}$"
SCRATCH_RESOURCE_TYPE_PATTERN = r"^[a-z][a-z0-9_-]{0,63}$"
SCRATCH_SHA256_PATTERN = r"^[a-f0-9]{64}$"

_REF_ID_RE = re.compile(SCRATCH_REF_ID_PATTERN)
_TOKEN_BOUNDARY_CHARS = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"
)


def contains_ascii_control(value: str) -> bool:
    """Return whether text contains a C0 or DEL control character."""

    return any(ord(char) < 32 or ord(char) == 127 for char in value)


class ScratchType(StrEnum):
    """Stable type segment used by ``scratch:<type>:<ref_id>`` tokens."""

    FILE = "file"
    PASTE = "paste"
    FOLDER = "folder"
    CONVERSATION = "conversation"
    ANNOTATION = "annotation"

    @property
    def is_local(self) -> bool:
        return self in {
            ScratchType.FILE,
            ScratchType.PASTE,
            ScratchType.FOLDER,
            ScratchType.CONVERSATION,
            ScratchType.ANNOTATION,
        }

    @property
    def is_uploaded(self) -> bool:
        return self in {ScratchType.FILE, ScratchType.PASTE}

    @property
    def is_external(self) -> bool:
        return not self.is_local


SCRATCH_TOKEN_PATTERN = (
    rf"^scratch:({'|'.join(member.value for member in ScratchType)}):"
    rf"({SCRATCH_REF_ID_PATTERN.removeprefix('^').removesuffix('$')})$"
)
SCRATCH_TOKEN_IN_TEXT_PATTERN = SCRATCH_TOKEN_PATTERN.removeprefix("^").removesuffix("$")
_SCRATCH_TOKEN_IN_TEXT_RE = re.compile(SCRATCH_TOKEN_IN_TEXT_PATTERN)


def format_scratch_token(scratch_type: ScratchType, ref_id: str) -> str:
    if _REF_ID_RE.fullmatch(ref_id) is None:
        raise ValueError("Invalid scratchpad reference ID")
    return f"scratch:{scratch_type.value}:{ref_id}"


class ScratchRefInput(BaseModel):
    """Untrusted typed identity supplied by Chat submission or prompt history."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    scratch_type: ScratchType
    ref_id: str = Field(min_length=12, max_length=100, pattern=SCRATCH_REF_ID_PATTERN)

    @property
    def token(self) -> str:
        return format_scratch_token(self.scratch_type, self.ref_id)


def parse_scratch_token(token: str) -> ScratchRefInput:
    """Parse a canonical token without resolving or authorizing it."""

    parts = token.split(":")
    if len(parts) != 3 or parts[0] != "scratch":
        raise ValueError("Invalid scratchpad token")
    try:
        scratch_type = ScratchType(parts[1])
    except ValueError as exc:
        raise ValueError("Unknown scratchpad reference type") from exc
    return ScratchRefInput(scratch_type=scratch_type, ref_id=parts[2])


def find_scratch_tokens(text: str) -> list[tuple[int, int, ScratchRefInput]]:
    """Find complete canonical tokens, never URL-safe ID prefixes."""

    matches: list[tuple[int, int, ScratchRefInput]] = []
    for match in _SCRATCH_TOKEN_IN_TEXT_RE.finditer(text):
        start, end = match.span()
        if start > 0 and text[start - 1] in _TOKEN_BOUNDARY_CHARS:
            continue
        if end < len(text) and text[end] in _TOKEN_BOUNDARY_CHARS:
            continue
        matches.append(
            (
                start,
                end,
                ScratchRefInput(
                    scratch_type=ScratchType(match.group(1)),
                    ref_id=match.group(2),
                ),
            )
        )
    return matches


class LocalContentTarget(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    kind: Literal["local_content"] = "local_content"
    content_id: str = Field(min_length=8, max_length=80)
    media_type: str = Field(min_length=1, max_length=255)
    size_bytes: int = Field(ge=0)
    sha256: str = Field(pattern=SCRATCH_SHA256_PATTERN)

    @field_validator("media_type")
    @classmethod
    def validate_media_type(cls, value: str) -> str:
        normalized = value.strip().lower()
        if not normalized or contains_ascii_control(normalized):
            raise ValueError("Invalid media type")
        return normalized


class ExternalContentTarget(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    kind: Literal["external"] = "external"
    resource_type: str = Field(
        min_length=1,
        max_length=64,
        pattern=SCRATCH_RESOURCE_TYPE_PATTERN,
    )
    resource_id: str = Field(min_length=1, max_length=512)
    canonical_url: str | None = Field(default=None, max_length=2048)

    @field_validator("resource_id")
    @classmethod
    def validate_resource_id(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized or contains_ascii_control(normalized):
            raise ValueError("Invalid external resource ID")
        return normalized

    @field_validator("canonical_url")
    @classmethod
    def validate_canonical_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if contains_ascii_control(normalized):
            raise ValueError("Canonical URL contains control characters")
        parsed = urlsplit(normalized)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.netloc
            or parsed.username is not None
            or parsed.password is not None
        ):
            raise ValueError("Canonical URL must be an HTTP(S) URL without credentials")
        return normalized


class LocalPathTarget(BaseModel):
    """A live local directory selected by a client."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    kind: Literal["local_path"] = "local_path"
    canonical_path: str = Field(min_length=1, max_length=4096)

    @field_validator("canonical_path")
    @classmethod
    def validate_canonical_path(cls, value: str) -> str:
        if contains_ascii_control(value):
            raise ValueError("Local path contains control characters")
        path = Path(value)
        if not path.is_absolute():
            raise ValueError("Local path must be absolute")
        return str(path)


ScratchTarget = Annotated[
    LocalContentTarget | LocalPathTarget | ExternalContentTarget,
    Field(discriminator="kind"),
]


def _validate_workspace_relative_path(value: str) -> str:
    """Validate a stable workspace-relative POSIX path for annotations."""

    normalized = value.replace("\\", "/").strip()
    path = PurePosixPath(normalized)
    if (
        not normalized
        or contains_ascii_control(normalized)
        or path.is_absolute()
        or bool(PureWindowsPath(normalized).drive)
        or any(part in {"", ".", ".."} for part in path.parts)
    ):
        raise ValueError("Annotation paths must be workspace-relative")
    return path.as_posix()


class MessageAnnotationTarget(BaseModel):
    """Stable locator for a whole-message or selected-text annotation."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    kind: Literal["message"] = "message"
    chat_id: str = Field(min_length=1, max_length=128)
    message_id: str = Field(min_length=1, max_length=256)
    role: Literal["user", "assistant", "plan"]
    selection_start: int | None = Field(default=None, ge=0)
    selection_end: int | None = Field(default=None, ge=1)

    @model_validator(mode="after")
    def validate_selection(self) -> Self:
        if contains_ascii_control(self.chat_id) or contains_ascii_control(self.message_id):
            raise ValueError("Annotation message identifiers contain control characters")
        if (self.selection_start is None) != (self.selection_end is None):
            raise ValueError("Annotation message selections require both offsets")
        if (
            self.selection_start is not None
            and self.selection_end is not None
            and self.selection_end <= self.selection_start
        ):
            raise ValueError("Annotation message selection end must follow its start")
        return self


def _validate_revision(value: str) -> str:
    normalized = value.strip()
    if not normalized or contains_ascii_control(normalized):
        raise ValueError("Invalid annotation file revision")
    return normalized


def _validate_optional_line_range(start: int | None, end: int | None) -> None:
    if (start is None) != (end is None):
        raise ValueError("File annotations require both line-range boundaries")
    if start is not None and end is not None and end < start:
        raise ValueError("File annotation line range is reversed")


class FileAnnotationTarget(BaseModel):
    """Stable locator for a whole workspace file or selected line range."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    kind: Literal["file"] = "file"
    path: str = Field(min_length=1, max_length=4096)
    revision: str = Field(min_length=1, max_length=256)
    start_line: int | None = Field(default=None, ge=1)
    end_line: int | None = Field(default=None, ge=1)

    @field_validator("path")
    @classmethod
    def validate_path(cls, value: str) -> str:
        return _validate_workspace_relative_path(value)

    @field_validator("revision")
    @classmethod
    def validate_revision(cls, value: str) -> str:
        return _validate_revision(value)

    @model_validator(mode="after")
    def validate_line_range(self) -> Self:
        _validate_optional_line_range(self.start_line, self.end_line)
        return self


class ArtifactAnnotationTarget(BaseModel):
    """Stable locator for one of the user's artifact files, or a line range in it.

    Artifact files live in the runtime's data dir, outside any workspace, so
    they are named by artifact id; the runtime resolves the file's path.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    kind: Literal["artifact"] = "artifact"
    artifact_id: str = Field(pattern=r"^art_[0-9a-f]{10}$")
    revision: str = Field(min_length=1, max_length=256)
    start_line: int | None = Field(default=None, ge=1)
    end_line: int | None = Field(default=None, ge=1)

    @field_validator("revision")
    @classmethod
    def validate_revision(cls, value: str) -> str:
        return _validate_revision(value)

    @model_validator(mode="after")
    def validate_line_range(self) -> Self:
        _validate_optional_line_range(self.start_line, self.end_line)
        return self


class DiffAnnotationTarget(BaseModel):
    """Stable locator for one selected side and line range in a Git diff."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    kind: Literal["diff"] = "diff"
    path: str = Field(min_length=1, max_length=4096)
    comparison_ref: str = Field(min_length=1, max_length=256)
    side: Literal["additions", "deletions"]
    start_line: int = Field(ge=1)
    end_line: int = Field(ge=1)
    patch_sha256: str = Field(pattern=SCRATCH_SHA256_PATTERN)

    @field_validator("path")
    @classmethod
    def validate_path(cls, value: str) -> str:
        return _validate_workspace_relative_path(value)

    @field_validator("comparison_ref")
    @classmethod
    def validate_comparison_ref(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized or contains_ascii_control(normalized):
            raise ValueError("Invalid annotation comparison reference")
        return normalized

    @model_validator(mode="after")
    def validate_line_range(self) -> Self:
        if self.end_line < self.start_line:
            raise ValueError("Diff annotation line range is reversed")
        return self


AnnotationTarget = Annotated[
    MessageAnnotationTarget
    | FileAnnotationTarget
    | DiffAnnotationTarget
    | ArtifactAnnotationTarget,
    Field(discriminator="kind"),
]


class AnnotationDescriptor(BaseModel):
    """Hydratable metadata for a user-authored annotation snapshot."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    comment: str = Field(min_length=1, max_length=8000)
    target: AnnotationTarget
    quote_sha256: str = Field(pattern=SCRATCH_SHA256_PATTERN)
    quote_preview: str = Field(max_length=500)

    @field_validator("comment", "quote_preview")
    @classmethod
    def reject_nulls(cls, value: str) -> str:
        if "\x00" in value:
            raise ValueError("Annotation text contains a null character")
        return value


class ScratchReference(BaseModel):
    """Validated metadata represented by a canonical Scratchpad token."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    type: Literal["scratch_ref"] = "scratch_ref"
    scratch_type: ScratchType
    ref_id: str = Field(min_length=12, max_length=100, pattern=SCRATCH_REF_ID_PATTERN)
    token: str = Field(min_length=20, max_length=128)
    provider_id: str = Field(
        min_length=1,
        max_length=64,
        pattern=SCRATCH_PROVIDER_ID_PATTERN,
    )
    display_name: str = Field(min_length=1, max_length=255)
    target: ScratchTarget
    annotation: AnnotationDescriptor | None = None

    @field_validator("display_name")
    @classmethod
    def validate_display_name(cls, value: str) -> str:
        if contains_ascii_control(value):
            raise ValueError("Display name contains control characters")
        return value

    @model_validator(mode="after")
    def validate_typed_target(self) -> Self:
        expected_token = format_scratch_token(self.scratch_type, self.ref_id)
        if self.token != expected_token:
            raise ValueError("scratch_reference_mismatch")

        if self.scratch_type.is_uploaded:
            if not isinstance(self.target, LocalContentTarget):
                raise ValueError("Uploaded scratchpad types require local content")
            if self.provider_id != "local":
                raise ValueError("Local scratchpad content must use the local provider")
        elif self.scratch_type == ScratchType.CONVERSATION:
            if not isinstance(self.target, LocalContentTarget):
                raise ValueError("Conversation scratchpad references require local content")
            if self.provider_id != "conversation":
                raise ValueError(
                    "Conversation scratchpad references must use the conversation provider"
                )
            if self.target.media_type != "text/markdown":
                raise ValueError("Conversation scratchpad references require Markdown content")
        elif self.scratch_type == ScratchType.ANNOTATION:
            if not isinstance(self.target, LocalContentTarget):
                raise ValueError("Annotation scratchpad references require local content")
            if self.provider_id != "annotation":
                raise ValueError(
                    "Annotation scratchpad references must use the annotation provider"
                )
            if self.target.media_type != "text/markdown":
                raise ValueError("Annotation scratchpad references require Markdown content")
            if self.annotation is None:
                raise ValueError("Annotation scratchpad references require annotation metadata")
        elif self.scratch_type == ScratchType.FOLDER:
            if not isinstance(self.target, LocalPathTarget):
                raise ValueError("Folder scratchpad references require a local path")
            if self.provider_id != "local":
                raise ValueError("Folder scratchpad references must use the local provider")
        else:
            if not isinstance(self.target, ExternalContentTarget):
                raise ValueError("External scratchpad types require an external locator")
        if self.scratch_type != ScratchType.ANNOTATION and self.annotation is not None:
            raise ValueError("Only annotation references may carry annotation metadata")
        return self

    @classmethod
    def create(
        cls,
        *,
        scratch_type: ScratchType,
        ref_id: str,
        provider_id: str,
        display_name: str,
        target: ScratchTarget,
        annotation: AnnotationDescriptor | None = None,
    ) -> Self:
        return cls(
            scratch_type=scratch_type,
            ref_id=ref_id,
            token=format_scratch_token(scratch_type, ref_id),
            provider_id=provider_id,
            display_name=display_name,
            target=target,
            annotation=annotation,
        )

    def identity(self) -> ScratchRefInput:
        return ScratchRefInput(scratch_type=self.scratch_type, ref_id=self.ref_id)


__all__ = [
    "AnnotationDescriptor",
    "AnnotationTarget",
    "ArtifactAnnotationTarget",
    "DiffAnnotationTarget",
    "ExternalContentTarget",
    "FileAnnotationTarget",
    "LocalContentTarget",
    "LocalPathTarget",
    "MessageAnnotationTarget",
    "SCRATCH_PROVIDER_ID_PATTERN",
    "SCRATCH_REF_ID_PATTERN",
    "SCRATCH_RESOURCE_TYPE_PATTERN",
    "SCRATCH_SHA256_PATTERN",
    "SCRATCH_TOKEN_IN_TEXT_PATTERN",
    "SCRATCH_TOKEN_PATTERN",
    "ScratchRefInput",
    "ScratchReference",
    "ScratchTarget",
    "ScratchType",
    "contains_ascii_control",
    "find_scratch_tokens",
    "format_scratch_token",
    "parse_scratch_token",
]
