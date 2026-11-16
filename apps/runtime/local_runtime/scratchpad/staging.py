"""Staging uploaded files, local folders and external locators into a draft."""

from __future__ import annotations

import hashlib
import uuid
from collections.abc import AsyncIterable
from functools import partial

import anyio
import anyio.to_thread
from pydantic import ValidationError

from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.scratchpad.content_files import canonical_directory
from local_runtime.scratchpad.contracts import ScratchpadError
from local_runtime.scratchpad.file_layout import (
    scratchpad_draft_item_path,
    scratchpad_transaction_path,
)
from local_runtime.scratchpad.manifest import ScratchpadManifestError
from local_runtime.scratchpad.schema import (
    DraftScratchpadManifest,
    LocalContentTarget,
    LocalPathTarget,
    ScratchDraftItem,
    ScratchType,
    ScratchUploadTransaction,
    format_scratch_token,
    utc_now,
)
from local_runtime.scratchpad.service_base import ScratchpadServiceBase
from local_runtime.scratchpad.validation import (
    manifest_error,
    normalize_display_name,
    normalize_media_type,
    validate_draft_id,
    validate_runtime_id,
    validate_upload_id,
)


def upload_item_for_id(
    manifest: DraftScratchpadManifest,
    upload_id: str,
) -> ScratchDraftItem | None:
    return next(
        (item for item in manifest.items.values() if item.upload_id == upload_id),
        None,
    )


def validate_upload_retry_metadata(
    item: ScratchDraftItem,
    *,
    scratch_type: ScratchType,
    display_name: str,
    media_type: str,
    expected_size: int | None,
) -> None:
    target = item.target
    if not isinstance(target, LocalContentTarget) or (
        item.scratch_type != scratch_type
        or item.display_name != display_name
        or target.media_type != media_type
        or (expected_size is not None and target.size_bytes != expected_size)
    ):
        raise ScratchpadError(
            "scratchpad_upload_idempotency_conflict",
            "Scratchpad upload ID was reused with different metadata",
            status_code=409,
        )


async def verify_idempotent_upload_content(
    item: ScratchDraftItem,
    chunks: AsyncIterable[bytes],
) -> None:
    target = item.target
    assert isinstance(target, LocalContentTarget)
    digest = hashlib.sha256()
    size_bytes = 0
    async for chunk in chunks:
        if not isinstance(chunk, bytes):
            raise ScratchpadError(
                "scratchpad_invalid_upload",
                "Scratchpad upload chunks must be bytes",
                status_code=400,
            )
        if not chunk:
            continue
        size_bytes += len(chunk)
        if size_bytes > target.size_bytes:
            raise ScratchpadError(
                "scratchpad_upload_idempotency_conflict",
                "Scratchpad upload ID was reused with different content",
                status_code=409,
            )
        digest.update(chunk)
    if size_bytes != target.size_bytes or digest.hexdigest() != target.sha256:
        raise ScratchpadError(
            "scratchpad_upload_idempotency_conflict",
            "Scratchpad upload ID was reused with different content",
            status_code=409,
        )


class ScratchpadStaging(ScratchpadServiceBase):
    """Stages content into a draft."""

    async def stage_local(
        self,
        workspace_id: str,
        draft_id: str,
        *,
        upload_id: str,
        scratch_type: ScratchType,
        display_name: str,
        media_type: str,
        chunks: AsyncIterable[bytes],
        expected_size: int | None = None,
    ) -> ScratchDraftItem:
        """Admit and stream raw content without buffering the full body.

        One durable per-draft upload lock covers admission through manifest
        installation. This prevents concurrent uploads (including from other
        runtime processes) from collectively exceeding the draft quota and
        bounds uncommitted local data to one item per draft.
        """

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        validate_draft_id(draft_id)
        normalized_upload_id = validate_upload_id(upload_id)
        if not scratch_type.is_uploaded:
            raise ScratchpadError(
                "scratchpad_type_mismatch",
                "Only file and paste references may contain uploaded bytes",
                status_code=422,
            )
        if expected_size is not None and expected_size < 0:
            raise ScratchpadError(
                "scratchpad_invalid_upload",
                "Scratchpad upload size is invalid",
                status_code=400,
            )

        normalized_name = normalize_display_name(
            display_name,
            fallback="pasted-text.txt" if scratch_type == ScratchType.PASTE else "upload.bin",
        )
        normalized_media_type = normalize_media_type(media_type)
        try:
            await self._reconcile_draft(workspace_id, draft_id, owner_id=owner_id)
            # Preflight before opening/iterating the request body. This both
            # rejects nonexistent/full drafts early and establishes that the
            # per-draft lock directory belongs to a real durable draft.
            async with self._workspace_lock(workspace_id):
                manifest = self._load_draft_required(
                    workspace_id,
                    draft_id,
                    owner_id=owner_id,
                )
                existing = upload_item_for_id(manifest, normalized_upload_id)
                if existing is None:
                    self._validate_upload_admission(manifest, expected_size=expected_size)
                else:
                    validate_upload_retry_metadata(
                        existing,
                        scratch_type=scratch_type,
                        display_name=normalized_name,
                        media_type=normalized_media_type,
                        expected_size=expected_size,
                    )

            async with self.manifests.lock_draft_upload(workspace_id, draft_id):
                # Re-evaluate after waiting because another process may have
                # completed an upload before this task acquired the lock.
                async with self._workspace_lock(workspace_id):
                    manifest = self._load_draft_required(
                        workspace_id,
                        draft_id,
                        owner_id=owner_id,
                    )
                    existing = upload_item_for_id(
                        manifest,
                        normalized_upload_id,
                    )
                    if existing is not None:
                        validate_upload_retry_metadata(
                            existing,
                            scratch_type=scratch_type,
                            display_name=normalized_name,
                            media_type=normalized_media_type,
                            expected_size=expected_size,
                        )
                        remaining_bytes = None
                    else:
                        remaining_bytes = self._validate_upload_admission(
                            manifest,
                            expected_size=expected_size,
                        )

                if existing is not None:
                    await verify_idempotent_upload_content(
                        existing,
                        chunks,
                    )
                    async with self._workspace_lock(workspace_id):
                        current_manifest = self._load_draft_required(
                            workspace_id,
                            draft_id,
                            owner_id=owner_id,
                        )
                        current = upload_item_for_id(
                            current_manifest,
                            normalized_upload_id,
                        )
                        if current is None or current.ref_id != existing.ref_id:
                            raise ScratchpadError(
                                "scratchpad_upload_idempotency_conflict",
                                "Scratchpad upload ID changed while retrying",
                                status_code=409,
                            )
                        validate_upload_retry_metadata(
                            current,
                            scratch_type=scratch_type,
                            display_name=normalized_name,
                            media_type=normalized_media_type,
                            expected_size=expected_size,
                        )
                        return current

                assert remaining_bytes is not None

                ref_id = f"ref_{uuid.uuid4().hex}"
                part_path = scratchpad_transaction_path(
                    self.data_root,
                    workspace_id,
                    draft_id,
                    ref_id,
                )
                digest = hashlib.sha256()
                size_bytes = 0
                transaction_recorded = False
                final_path = scratchpad_draft_item_path(
                    self.data_root,
                    workspace_id,
                    draft_id,
                    ref_id,
                )
                try:
                    async with await anyio.open_file(part_path, "xb") as output:
                        async for chunk in chunks:
                            if not isinstance(chunk, bytes):
                                raise ScratchpadError(
                                    "scratchpad_invalid_upload",
                                    "Scratchpad upload chunks must be bytes",
                                    status_code=400,
                                )
                            if not chunk:
                                continue
                            size_bytes += len(chunk)
                            if size_bytes > self.limits.max_item_bytes:
                                raise ScratchpadError(
                                    "scratchpad_item_too_large",
                                    (
                                        "Scratchpad items are limited to "
                                        f"{self.limits.max_item_bytes} bytes"
                                    ),
                                    status_code=413,
                                )
                            if size_bytes > remaining_bytes:
                                raise ScratchpadError(
                                    "scratchpad_draft_byte_limit",
                                    (
                                        "Scratchpad draft local content exceeds the "
                                        f"{self.limits.max_local_bytes_per_draft}-byte limit"
                                    ),
                                    status_code=413,
                                )
                            digest.update(chunk)
                            await output.write(chunk)

                    if expected_size is not None and size_bytes != expected_size:
                        raise ScratchpadError(
                            "scratchpad_upload_size_mismatch",
                            "Scratchpad upload body size does not match Content-Length",
                            status_code=400,
                        )

                    sha256 = digest.hexdigest()
                    target = LocalContentTarget(
                        content_id=f"sha256:{sha256}",
                        media_type=normalized_media_type,
                        size_bytes=size_bytes,
                        sha256=sha256,
                    )
                    item = ScratchDraftItem(
                        scratch_type=scratch_type,
                        ref_id=ref_id,
                        token=format_scratch_token(scratch_type, ref_id),
                        provider_id="local",
                        display_name=normalized_name,
                        target=target,
                        upload_id=normalized_upload_id,
                    )

                    async with self._workspace_lock(workspace_id):
                        manifest = self._load_draft_required(
                            workspace_id,
                            draft_id,
                            owner_id=owner_id,
                        )
                        self._validate_draft_capacity(manifest, incoming_bytes=size_bytes)
                        transaction = ScratchUploadTransaction(
                            workspace_id=workspace_id,
                            draft_id=draft_id,
                            item=item,
                        )
                        # Persist the commit intent before moving bytes. A
                        # restart can now finish either side of the remaining
                        # blob/manifest boundary deterministically.
                        self.manifests.save_upload_transaction(transaction)
                        transaction_recorded = True
                        atomic_replace(part_path, final_path)
                        items = dict(manifest.items)
                        items[ref_id] = item
                        updated = DraftScratchpadManifest(
                            **manifest.model_dump(exclude={"items", "updated_at"}),
                            items=items,
                            updated_at=utc_now(),
                        )
                        self.manifests.save_draft(updated)
                        self.manifests.discard_upload_transaction(
                            workspace_id,
                            draft_id,
                            ref_id,
                        )
                    return item
                except BaseException:
                    # Only the active upload transaction is removed. Once
                    # installed in items/, content is committed and Scratchpad
                    # never deletes it.
                    part_path.unlink(missing_ok=True)
                    if transaction_recorded and not final_path.exists():
                        self.manifests.discard_upload_transaction(
                            workspace_id,
                            draft_id,
                            ref_id,
                        )
                    raise
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc

    def _validate_upload_admission(
        self,
        manifest: DraftScratchpadManifest,
        *,
        expected_size: int | None,
    ) -> int:
        """Validate current capacity and return remaining local byte quota."""

        self._validate_draft_capacity(manifest, incoming_bytes=0)
        if expected_size is not None and expected_size > self.limits.max_item_bytes:
            raise ScratchpadError(
                "scratchpad_item_too_large",
                f"Scratchpad items are limited to {self.limits.max_item_bytes} bytes",
                status_code=413,
            )
        local_bytes = sum(
            item.target.size_bytes
            for item in manifest.items.values()
            if isinstance(item.target, LocalContentTarget)
        )
        remaining = self.limits.max_local_bytes_per_draft - local_bytes
        if expected_size is not None and expected_size > remaining:
            raise ScratchpadError(
                "scratchpad_draft_byte_limit",
                (
                    "Scratchpad draft local content exceeds the "
                    f"{self.limits.max_local_bytes_per_draft}-byte limit"
                ),
                status_code=413,
            )
        return remaining

    async def stage_local_path(
        self,
        workspace_id: str,
        draft_id: str,
        *,
        scratch_type: ScratchType,
        display_name: str,
        path: str,
    ) -> ScratchDraftItem:
        """Stage a live local directory locator without copying its contents."""

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        validate_draft_id(draft_id)
        if scratch_type != ScratchType.FOLDER:
            raise ScratchpadError(
                "scratchpad_type_mismatch",
                "Local path locators require the folder Scratchpad type",
                status_code=422,
            )
        canonical_path = await anyio.to_thread.run_sync(
            partial(
                canonical_directory,
                path,
                code="scratchpad_folder_unavailable",
            )
        )
        await self._reconcile_draft(workspace_id, draft_id, owner_id=owner_id)

        ref_id = f"ref_{uuid.uuid4().hex}"
        try:
            target = LocalPathTarget(canonical_path=str(canonical_path))
            item = ScratchDraftItem(
                scratch_type=ScratchType.FOLDER,
                ref_id=ref_id,
                token=format_scratch_token(ScratchType.FOLDER, ref_id),
                provider_id="local",
                display_name=normalize_display_name(
                    display_name,
                    fallback=canonical_path.name or "folder",
                ),
                target=target,
            )
        except ValidationError as exc:
            raise ScratchpadError(
                "scratchpad_invalid_path",
                "Local Scratchpad folder metadata is invalid",
                status_code=422,
            ) from exc

        try:
            async with self._workspace_lock(workspace_id):
                manifest = self._load_draft_required(
                    workspace_id,
                    draft_id,
                    owner_id=owner_id,
                )
                self._validate_draft_capacity(manifest, incoming_bytes=0)
                items = dict(manifest.items)
                items[ref_id] = item
                updated = DraftScratchpadManifest(
                    **manifest.model_dump(exclude={"items", "updated_at"}),
                    items=items,
                    updated_at=utc_now(),
                )
                self.manifests.save_draft(updated)
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc
        return item
