"""State and checks every part of ``ScratchpadService`` shares."""

from __future__ import annotations

from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import TYPE_CHECKING

import anyio
import anyio.to_thread

from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.scratchpad.content_files import validate_local_file
from local_runtime.scratchpad.contracts import (
    ChatOwnershipResolver,
    ConversationCatalogResolver,
    ConversationSnapshotResolver,
    CurrentUserResolver,
    ExternalReferenceAuthorizer,
    ProviderAvailabilityResolver,
    ScratchpadError,
    ScratchpadLimits,
)
from local_runtime.scratchpad.file_layout import (
    chat_scratchpad_agent_dir,
    chat_scratchpad_dir,
    chat_scratchpad_inputs_dir,
    chat_scratchpad_objects_dir,
    chat_scratchpad_work_dir,
    scratchpad_draft_dir,
    scratchpad_draft_item_path,
    scratchpad_draft_items_dir,
    scratchpad_draft_transactions_dir,
    scratchpad_drafts_dir,
    scratchpad_transaction_path,
    workspace_scratchpad_dir,
)
from local_runtime.scratchpad.manifest import (
    ScratchpadManifestError,
    ScratchpadManifestRepository,
)
from local_runtime.scratchpad.schema import (
    DraftScratchpadManifest,
    LocalContentTarget,
    contains_ascii_control,
    utc_now,
)
from local_runtime.scratchpad.storage import ensure_storage_directory, storage_path
from local_runtime.scratchpad.validation import (
    manifest_error,
    require_owner,
    same_ref,
)

if TYPE_CHECKING:
    from local_runtime.persistence.sql.workspace_store import WorkspaceStore


class ScratchpadServiceBase:
    """Construction, ownership checks, locks and draft reconciliation."""

    def __init__(
        self,
        data_root: Path,
        *,
        workspace_store: WorkspaceStore | None = None,
        limits: ScratchpadLimits | None = None,
        provider_availability_resolver: ProviderAvailabilityResolver | None = None,
        current_user_resolver: CurrentUserResolver | None = None,
        chat_ownership_resolver: ChatOwnershipResolver | None = None,
        external_reference_authorizer: ExternalReferenceAuthorizer | None = None,
        conversation_snapshot_resolver: ConversationSnapshotResolver | None = None,
        conversation_catalog_resolver: ConversationCatalogResolver | None = None,
    ) -> None:
        self.data_root = storage_path(data_root)
        self.workspace_store = workspace_store
        self.limits = limits or ScratchpadLimits()
        self.provider_availability_resolver = provider_availability_resolver
        self.current_user_resolver = current_user_resolver
        self.chat_ownership_resolver = chat_ownership_resolver
        self.external_reference_authorizer = external_reference_authorizer
        self.conversation_snapshot_resolver = conversation_snapshot_resolver
        self.conversation_catalog_resolver = conversation_catalog_resolver
        self.manifests = ScratchpadManifestRepository(self.data_root)

    async def _require_workspace(self, workspace_id: str) -> None:
        if self.workspace_store is None:
            return
        try:
            await self.workspace_store.get_required(workspace_id)
        except (KeyError, LookupError) as exc:
            raise ScratchpadError(
                "workspace_not_found",
                "Workspace not found",
                status_code=404,
            ) from exc

    @asynccontextmanager
    async def _workspace_lock(self, workspace_id: str) -> AsyncGenerator[None]:
        """Acquire the process-shared file lock without blocking the event loop."""

        async with self.manifests.lock_workspace(workspace_id):
            yield

    async def _current_owner_id(self) -> str:
        owner_id = (
            "local-runtime"
            if self.current_user_resolver is None
            else await self.current_user_resolver()
        )
        normalized = str(owner_id).strip()
        if not normalized or len(normalized) > 256 or contains_ascii_control(normalized):
            raise ScratchpadError(
                "scratchpad_invalid_owner",
                "Current Scratchpad owner identity is invalid",
                status_code=403,
            )
        return normalized

    async def _require_chat_owner(
        self,
        workspace_id: str,
        chat_id: str,
        owner_id: str,
    ) -> None:
        chat_workspace_id = await self._require_chat_owner_on_runtime(chat_id, owner_id)
        if chat_workspace_id is not None and chat_workspace_id != workspace_id:
            raise ScratchpadError(
                "scratchpad_workspace_mismatch",
                "Scratchpad Chat does not belong to this workspace",
                status_code=403,
            )

    async def _require_chat_owner_on_runtime(
        self,
        chat_id: str,
        owner_id: str,
    ) -> str | None:
        """Authorize a Chat owned by this Runtime without constraining its workspace."""

        if self.chat_ownership_resolver is None:
            return None
        try:
            chat_owner_id, chat_workspace_id = await self.chat_ownership_resolver(chat_id)
        except (KeyError, LookupError) as exc:
            raise ScratchpadError(
                "scratchpad_chat_not_found",
                "Scratchpad Chat not found",
                status_code=404,
            ) from exc
        require_owner(str(chat_owner_id), owner_id, resource="Chat")
        return str(chat_workspace_id)

    def _load_draft_required(
        self,
        workspace_id: str,
        draft_id: str,
        *,
        owner_id: str,
    ) -> DraftScratchpadManifest:
        manifest = self.manifests.load_draft(workspace_id, draft_id)
        if manifest is None:
            raise ScratchpadError(
                "scratchpad_draft_not_found",
                "Scratchpad draft not found",
                status_code=404,
            )
        require_owner(manifest.owner_id, owner_id, resource="draft")
        return manifest

    def _ensure_draft_dirs(self, workspace_id: str, draft_id: str) -> None:
        for path in (
            workspace_scratchpad_dir(self.data_root, workspace_id),
            scratchpad_drafts_dir(self.data_root, workspace_id),
            scratchpad_draft_dir(self.data_root, workspace_id, draft_id),
            scratchpad_draft_items_dir(self.data_root, workspace_id, draft_id),
            scratchpad_draft_transactions_dir(self.data_root, workspace_id, draft_id),
        ):
            ensure_storage_directory(path)

    def _ensure_chat_dirs(self, workspace_id: str, chat_id: str) -> None:
        for path in (
            chat_scratchpad_dir(self.data_root, workspace_id, chat_id),
            chat_scratchpad_objects_dir(self.data_root, workspace_id, chat_id),
            chat_scratchpad_agent_dir(self.data_root, workspace_id, chat_id),
            chat_scratchpad_inputs_dir(self.data_root, workspace_id, chat_id),
            chat_scratchpad_work_dir(self.data_root, workspace_id, chat_id),
        ):
            ensure_storage_directory(path)

    def _validate_draft_capacity(
        self,
        manifest: DraftScratchpadManifest,
        *,
        incoming_bytes: int,
    ) -> None:
        # Soft-abandoned content remains committed and therefore continues to
        # count toward both limits until a future pruning feature owns removal.
        if len(manifest.items) >= self.limits.max_items_per_draft:
            raise ScratchpadError(
                "scratchpad_draft_item_limit",
                f"Scratchpad drafts are limited to {self.limits.max_items_per_draft} items",
                status_code=413,
            )
        local_bytes = sum(
            item.target.size_bytes
            for item in manifest.items.values()
            if isinstance(item.target, LocalContentTarget)
        )
        if local_bytes + incoming_bytes > self.limits.max_local_bytes_per_draft:
            raise ScratchpadError(
                "scratchpad_draft_byte_limit",
                (
                    "Scratchpad draft local content exceeds the "
                    f"{self.limits.max_local_bytes_per_draft}-byte limit"
                ),
                status_code=413,
            )

    async def _reconcile_draft(
        self,
        workspace_id: str,
        draft_id: str,
        *,
        owner_id: str,
    ) -> DraftScratchpadManifest:
        """Finish durable upload commits and discard failed stream artifacts.

        Acquiring the per-draft upload lock proves there is no live writer for
        this draft. A bare ``.part`` therefore represents an interrupted
        uncommitted stream and is the only content this feature physically
        removes outside an explicit cancellation/failure path.
        """

        try:
            # Do not let lock creation manufacture a nonexistent draft tree.
            async with self._workspace_lock(workspace_id):
                self._load_draft_required(
                    workspace_id,
                    draft_id,
                    owner_id=owner_id,
                )
                self._ensure_draft_dirs(workspace_id, draft_id)

            async with self.manifests.lock_draft_upload(workspace_id, draft_id):
                async with self._workspace_lock(workspace_id):
                    manifest = self._load_draft_required(
                        workspace_id,
                        draft_id,
                        owner_id=owner_id,
                    )
                    transactions = self.manifests.list_upload_transactions(
                        workspace_id,
                        draft_id,
                    )
                    transaction_refs = {transaction.item.ref_id for transaction in transactions}
                    items = dict(manifest.items)
                    changed = False
                    for transaction in transactions:
                        if (
                            transaction.workspace_id != workspace_id
                            or transaction.draft_id != draft_id
                        ):
                            raise ScratchpadError(
                                "scratchpad_transaction_mismatch",
                                "Scratchpad upload transaction ownership is invalid",
                                status_code=409,
                            )
                        item = transaction.item
                        assert isinstance(item.target, LocalContentTarget)
                        part_path = scratchpad_transaction_path(
                            self.data_root,
                            workspace_id,
                            draft_id,
                            item.ref_id,
                        )
                        final_path = scratchpad_draft_item_path(
                            self.data_root,
                            workspace_id,
                            draft_id,
                            item.ref_id,
                        )
                        if final_path.exists():
                            await anyio.to_thread.run_sync(
                                validate_local_file,
                                final_path,
                                item.target,
                            )
                            part_path.unlink(missing_ok=True)
                        elif part_path.exists():
                            await anyio.to_thread.run_sync(
                                validate_local_file,
                                part_path,
                                item.target,
                            )
                            atomic_replace(part_path, final_path)
                        else:
                            raise ScratchpadError(
                                "scratchpad_content_missing",
                                "Scratchpad upload transaction has no content",
                                status_code=409,
                            )

                        existing = items.get(item.ref_id)
                        if existing is not None and (
                            not same_ref(existing, item)
                            or existing.upload_id != item.upload_id
                        ):
                            raise ScratchpadError(
                                "scratchpad_reference_conflict",
                                "Scratchpad upload transaction conflicts with its draft",
                                status_code=409,
                            )
                        existing_upload = (
                            next(
                                (
                                    candidate
                                    for candidate in items.values()
                                    if candidate.upload_id == item.upload_id
                                ),
                                None,
                            )
                            if item.upload_id is not None
                            else None
                        )
                        if existing_upload is not None and existing_upload.ref_id != item.ref_id:
                            raise ScratchpadError(
                                "scratchpad_upload_idempotency_conflict",
                                "Scratchpad upload ID is already committed to another item",
                                status_code=409,
                            )
                        if existing is None:
                            items[item.ref_id] = item
                            changed = True

                    if changed:
                        manifest = DraftScratchpadManifest(
                            **manifest.model_dump(exclude={"items", "updated_at"}),
                            items=items,
                            updated_at=utc_now(),
                        )
                        self.manifests.save_draft(manifest)

                    for transaction in transactions:
                        self.manifests.discard_upload_transaction(
                            workspace_id,
                            draft_id,
                            transaction.item.ref_id,
                        )

                    transaction_dir = scratchpad_draft_transactions_dir(
                        self.data_root,
                        workspace_id,
                        draft_id,
                    )
                    for part_path in transaction_dir.glob("ref_*.part"):
                        if part_path.stem not in transaction_refs:
                            part_path.unlink(missing_ok=True)

                    return manifest
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc
