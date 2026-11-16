"""Immutable Scratchpad content on disk: installing, hashing and resolving it."""

from __future__ import annotations

import hashlib
import shutil
import stat
import uuid
from collections.abc import Sequence
from pathlib import Path

from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.scratchpad.contracts import (
    ScratchpadError,
    ScratchpadImageContent,
    ScratchpadLocalContent,
)
from local_runtime.scratchpad.schema import (
    LocalContentTarget,
    LocalPathTarget,
    ScratchChatItem,
    ScratchRef,
    ScratchResolvedRef,
    ScratchType,
    contains_ascii_control,
)
from local_runtime.scratchpad.storage import ensure_storage_directory
from local_runtime.scratchpad.validation import ref_payload

_AGENT_FILENAME_MAX_BYTES = 240


_CANONICAL_AGENT_SUFFIX_BY_MEDIA_TYPE = {
    "application/pdf": ".pdf",
    "image/gif": ".gif",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "text/markdown": ".md",
}


_COMPATIBLE_AGENT_SUFFIXES_BY_MEDIA_TYPE = {
    "application/pdf": (".pdf",),
    "image/gif": (".gif",),
    "image/jpeg": (".jpg", ".jpeg"),
    "image/jpg": (".jpg", ".jpeg"),
    "image/png": (".png",),
    "image/webp": (".webp",),
    "text/markdown": (".md", ".markdown"),
}


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as file:
        while chunk := file.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def install_immutable(source: Path, destination: Path, *, sha256: str) -> None:
    ensure_storage_directory(destination.parent)
    if destination.exists():
        if (
            not destination.is_file()
            or destination.is_symlink()
            or sha256_file(destination) != sha256
        ):
            raise ScratchpadError(
                "scratchpad_content_conflict",
                "Existing Scratchpad content does not match its manifest",
                status_code=409,
            )
        return

    transaction = destination.parent / f".{uuid.uuid4().hex}.part"
    try:
        # Do not hard-link agent-visible files to canonical objects: a
        # later write through either path would mutate both names and
        # violate manifest immutability.  ``copyfile`` is intentionally
        # used here; filesystems may optimize it internally (for example
        # with copy-on-write cloning) without sharing mutable inode data.
        shutil.copyfile(source, transaction)
        if sha256_file(transaction) != sha256:
            raise ScratchpadError(
                "scratchpad_content_corrupt",
                "Scratchpad content changed while it was being installed",
                status_code=409,
            )
        atomic_replace(transaction, destination)
    except BaseException:
        transaction.unlink(missing_ok=True)
        raise


def require_regular_file(path: Path, *, code: str) -> None:
    try:
        mode = path.lstat().st_mode
    except (FileNotFoundError, OSError) as exc:
        raise ScratchpadError(code, "Scratchpad file not found", status_code=404) from exc
    if stat.S_ISLNK(mode) or not stat.S_ISREG(mode):
        raise ScratchpadError(
            "scratchpad_non_regular_file",
            "Scratchpad content must be a regular non-symlink file",
            status_code=422,
        )


def validate_local_file(path: Path, target: LocalContentTarget) -> None:
    require_regular_file(
        path,
        code="scratchpad_content_missing",
    )
    if (
        path.stat().st_size != target.size_bytes
        or sha256_file(path) != target.sha256
    ):
        raise ScratchpadError(
            "scratchpad_content_corrupt",
            "Scratchpad transaction content does not match its metadata",
            status_code=409,
        )


def validated_image_content(
    path: Path,
    item: ScratchRef,
) -> ScratchpadImageContent:
    target = item.target
    if (
        item.scratch_type != ScratchType.FILE
        or not isinstance(target, LocalContentTarget)
        or not target.media_type.startswith("image/")
    ):
        raise ScratchpadError(
            "scratchpad_preview_unsupported",
            "Only local image references support previews",
            status_code=415,
        )
    validate_local_file(path, target)
    return ScratchpadImageContent(
        path=path.resolve(strict=True),
        media_type=target.media_type,
    )


def validated_local_content(
    path: Path,
    item: ScratchRef,
) -> ScratchpadLocalContent:
    target = item.target
    if not isinstance(target, LocalContentTarget):
        raise ScratchpadError(
            "scratchpad_preview_unsupported",
            "Only uploaded local references expose content",
            status_code=415,
        )
    validate_local_file(path, target)
    return ScratchpadLocalContent(
        path=path.resolve(strict=True),
        media_type=target.media_type,
        display_name=item.display_name,
    )


def canonical_directory(
    value: str,
    *,
    code: str,
    expected: Path | None = None,
) -> Path:
    if (
        not value
        or len(value) > 4096
        or contains_ascii_control(value)
        or not Path(value).is_absolute()
    ):
        raise ScratchpadError(
            "scratchpad_invalid_path",
            "Scratchpad folder path must be a bounded absolute path",
            status_code=422,
        )
    candidate = Path(value)
    try:
        resolved = candidate.resolve(strict=True)
    except (FileNotFoundError, OSError) as exc:
        raise ScratchpadError(
            code,
            "Scratchpad folder is no longer available",
            status_code=409,
        ) from exc
    if not resolved.is_dir():
        raise ScratchpadError(
            "scratchpad_invalid_path",
            "Scratchpad folder path must identify a directory",
            status_code=422,
        )
    if expected is not None and resolved != expected:
        raise ScratchpadError(
            code,
            "Scratchpad folder path no longer resolves to its staged directory",
            status_code=409,
        )
    return resolved


def agent_filename(ref_id: str, display_name: str, media_type: str) -> str:
    """Build a collision-safe agent path without mutating display metadata.

    Console and common shell tools recognize content by suffix. The
    manifest's validated media type therefore determines a canonical
    agent-only suffix, while ``display_name`` remains exactly the
    UI-facing value stored in metadata.
    """

    normalized_media_type = media_type.split(";", 1)[0].strip().lower()
    canonical_suffix = _CANONICAL_AGENT_SUFFIX_BY_MEDIA_TYPE.get(normalized_media_type)
    stem = display_name
    if canonical_suffix is not None:
        lowered = stem.lower()
        for compatible_suffix in _COMPATIBLE_AGENT_SUFFIXES_BY_MEDIA_TYPE[
            normalized_media_type
        ]:
            if lowered.endswith(compatible_suffix):
                stem = stem[: -len(compatible_suffix)]
                break

    prefix = f"{ref_id}-"
    suffix = canonical_suffix or ""
    max_stem_bytes = (
        _AGENT_FILENAME_MAX_BYTES - len(prefix.encode("utf-8")) - len(suffix.encode("utf-8"))
    )
    while len(stem.encode("utf-8")) > max_stem_bytes:
        stem = stem[:-1]
    if not stem:
        stem = "content"
    return f"{prefix}{stem}{suffix}"


def resolve_chat_items(
    root: Path,
    items: Sequence[ScratchChatItem],
) -> list[ScratchResolvedRef]:
    return [resolve_chat_item(root, item) for item in items]


def resolve_chat_item(root: Path, item: ScratchChatItem) -> ScratchResolvedRef:
    local_path: Path | None = None
    if isinstance(item.target, LocalPathTarget):
        local_path = canonical_directory(
            item.target.canonical_path,
            code="scratchpad_folder_unavailable",
            expected=Path(item.target.canonical_path),
        )
    elif item.agent_path is not None:
        candidate = root / item.agent_path
        try:
            resolved = candidate.resolve(strict=True)
        except (FileNotFoundError, OSError) as exc:
            raise ScratchpadError(
                "scratchpad_content_missing",
                "Scratchpad agent input is missing",
                status_code=409,
            ) from exc
        root_resolved = root.resolve()
        if not resolved.is_relative_to(root_resolved):
            raise ScratchpadError(
                "scratchpad_invalid_path",
                "Scratchpad agent path escapes its Chat root",
                status_code=409,
            )
        require_regular_file(
            candidate,
            code="scratchpad_content_missing",
        )
        if isinstance(item.target, LocalContentTarget) and (
            resolved.stat().st_size != item.target.size_bytes
            or sha256_file(resolved) != item.target.sha256
        ):
            raise ScratchpadError(
                "scratchpad_content_corrupt",
                "Scratchpad agent content does not match its manifest",
                status_code=409,
            )
        local_path = resolved
    return ScratchResolvedRef(**ref_payload(item), local_path=local_path)
