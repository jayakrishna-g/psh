"""Durable Scratchpad application service.

The service is intentionally independent from ChatAgent and Pydantic-AI. It
stages immutable content, records external locators, snapshots typed draft
references into a Chat, and exposes a manifest-backed run scope for the agent
capability to consume.
"""

from __future__ import annotations

import uuid
from functools import partial

import anyio
import anyio.to_thread

from local_runtime.scratchpad.chat_refs import ScratchpadChatRefs
from local_runtime.scratchpad.claims import ScratchpadClaims
from local_runtime.scratchpad.content_files import (
    validated_image_content,
    validated_local_content,
)
from local_runtime.scratchpad.contracts import (
    ScratchpadError,
    ScratchpadImageContent,
    ScratchpadLocalContent,
)
from local_runtime.scratchpad.file_layout import (
    chat_scratchpad_object_path,
    scratchpad_draft_item_path,
)
from local_runtime.scratchpad.manifest import ScratchpadManifestError
from local_runtime.scratchpad.schema import (
    DraftScratchpadManifest,
    LocalContentTarget,
    ScratchDraftItem,
    ScratchItemState,
    ScratchpadProviderAvailability,
    ScratchType,
    utc_now,
)
from local_runtime.scratchpad.snapshot_staging import ScratchpadSnapshotStaging
from local_runtime.scratchpad.staging import ScratchpadStaging
from local_runtime.scratchpad.validation import (
    manifest_error,
    require_owner,
    validate_draft_id,
    validate_ref_id,
    validate_runtime_id,
)


class ScratchpadService(
    ScratchpadStaging,
    ScratchpadSnapshotStaging,
    ScratchpadClaims,
    ScratchpadChatRefs,
):
    """Workspace-scoped Scratchpad staging and Chat snapshot service.

    Each base class owns one part of it (see ``service_base.py``); this
    class adds drafts and reading their content.
    """

    async def create_draft(
        self,
        workspace_id: str,
        *,
        draft_id: str | None = None,
    ) -> DraftScratchpadManifest:
        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        normalized_draft_id = draft_id or f"draft_{uuid.uuid4().hex}"
        validate_draft_id(normalized_draft_id)

        try:
            async with self._workspace_lock(workspace_id):
                existing = self.manifests.load_draft(workspace_id, normalized_draft_id)
                if existing is not None:
                    require_owner(existing.owner_id, owner_id, resource="draft")
                    return existing
                self._ensure_draft_dirs(workspace_id, normalized_draft_id)
                manifest = DraftScratchpadManifest(
                    workspace_id=workspace_id,
                    draft_id=normalized_draft_id,
                    owner_id=owner_id,
                )
                self.manifests.save_draft(manifest)
                return manifest
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc

    async def get_draft(
        self,
        workspace_id: str,
        draft_id: str,
    ) -> DraftScratchpadManifest:
        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        validate_draft_id(draft_id)
        return await self._reconcile_draft(workspace_id, draft_id, owner_id=owner_id)

    async def get_draft_image(
        self,
        workspace_id: str,
        draft_id: str,
        ref_id: str,
    ) -> ScratchpadImageContent:
        """Resolve one owner-authorized open draft image for client preview."""

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        validate_draft_id(draft_id)
        validate_ref_id(ref_id)
        draft = await self._reconcile_draft(
            workspace_id,
            draft_id,
            owner_id=owner_id,
        )
        item = draft.items.get(ref_id)
        if item is None:
            raise ScratchpadError(
                "scratchpad_reference_not_found",
                "Scratchpad reference not found in the selected draft",
                status_code=404,
            )
        if item.state != ScratchItemState.OPEN:
            raise ScratchpadError(
                "scratchpad_preview_unavailable",
                "Scratchpad preview is unavailable for this draft item",
                status_code=409,
            )
        path = scratchpad_draft_item_path(
            self.data_root,
            workspace_id,
            draft_id,
            ref_id,
        )
        return await anyio.to_thread.run_sync(partial(validated_image_content, path, item))

    async def get_draft_content(
        self,
        workspace_id: str,
        draft_id: str,
        ref_id: str,
    ) -> ScratchpadLocalContent:
        """Resolve owner-authorized bytes for one open draft attachment."""

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        validate_draft_id(draft_id)
        validate_ref_id(ref_id)
        draft = await self._reconcile_draft(
            workspace_id,
            draft_id,
            owner_id=owner_id,
        )
        item = draft.items.get(ref_id)
        if item is None:
            raise ScratchpadError(
                "scratchpad_reference_not_found",
                "Scratchpad reference not found in the selected draft",
                status_code=404,
            )
        if item.state != ScratchItemState.OPEN:
            raise ScratchpadError(
                "scratchpad_preview_unavailable",
                "Scratchpad preview is unavailable for this draft item",
                status_code=409,
            )
        path = scratchpad_draft_item_path(
            self.data_root,
            workspace_id,
            draft_id,
            ref_id,
        )
        return await anyio.to_thread.run_sync(
            partial(validated_local_content, path, item)
        )

    async def get_chat_image(
        self,
        workspace_id: str,
        chat_id: str,
        ref_id: str,
    ) -> ScratchpadImageContent:
        """Resolve one owner-authorized immutable Chat image for client preview."""

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        chat_id = validate_runtime_id(chat_id, "chat")
        validate_ref_id(ref_id)
        await self._require_chat_owner(workspace_id, chat_id, owner_id)
        try:
            async with self._workspace_lock(workspace_id):
                manifest = self.manifests.load_chat(workspace_id, chat_id)
                if manifest is None:
                    raise ScratchpadError(
                        "scratchpad_chat_not_found",
                        "Scratchpad Chat manifest not found",
                        status_code=404,
                    )
                require_owner(manifest.owner_id, owner_id, resource="Chat")
                item = manifest.references.get(ref_id)
                if item is None:
                    raise ScratchpadError(
                        "scratchpad_reference_not_found",
                        "Scratchpad reference is not available in this Chat",
                        status_code=404,
                    )
                target = item.target
                if not isinstance(target, LocalContentTarget):
                    raise ScratchpadError(
                        "scratchpad_preview_unsupported",
                        "Only local image references support previews",
                        status_code=415,
                    )
                path = chat_scratchpad_object_path(
                    self.data_root,
                    workspace_id,
                    chat_id,
                    target.sha256,
                )
                return await anyio.to_thread.run_sync(
                    partial(validated_image_content, path, item)
                )
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc

    async def get_chat_content(
        self,
        workspace_id: str,
        chat_id: str,
        ref_id: str,
    ) -> ScratchpadLocalContent:
        """Resolve owner-authorized immutable local bytes from one Chat reference."""

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        chat_id = validate_runtime_id(chat_id, "chat")
        validate_ref_id(ref_id)
        await self._require_chat_owner(workspace_id, chat_id, owner_id)
        try:
            async with self._workspace_lock(workspace_id):
                manifest = self.manifests.load_chat(workspace_id, chat_id)
                if manifest is None:
                    raise ScratchpadError(
                        "scratchpad_chat_not_found",
                        "Scratchpad Chat manifest not found",
                        status_code=404,
                    )
                require_owner(manifest.owner_id, owner_id, resource="Chat")
                item = manifest.references.get(ref_id)
                if item is None:
                    raise ScratchpadError(
                        "scratchpad_reference_not_found",
                        "Scratchpad reference is not available in this Chat",
                        status_code=404,
                    )
                target = item.target
                if not isinstance(target, LocalContentTarget):
                    raise ScratchpadError(
                        "scratchpad_preview_unsupported",
                        "Only uploaded local references expose content",
                        status_code=415,
                    )
                path = chat_scratchpad_object_path(
                    self.data_root,
                    workspace_id,
                    chat_id,
                    target.sha256,
                )
                return await anyio.to_thread.run_sync(
                    partial(validated_local_content, path, item)
                )
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc

    async def abandon(
        self,
        workspace_id: str,
        draft_id: str,
        ref_id: str,
    ) -> ScratchDraftItem:
        """Soft-abandon an open item; its metadata and bytes remain durable."""

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        validate_draft_id(draft_id)
        validate_ref_id(ref_id)
        await self._reconcile_draft(workspace_id, draft_id, owner_id=owner_id)
        try:
            async with self._workspace_lock(workspace_id):
                manifest = self._load_draft_required(
                    workspace_id,
                    draft_id,
                    owner_id=owner_id,
                )
                item = manifest.items.get(ref_id)
                if item is None:
                    raise ScratchpadError(
                        "scratchpad_reference_not_found",
                        "Scratchpad reference not found",
                        status_code=404,
                    )
                if item.state == ScratchItemState.CLAIMED:
                    raise ScratchpadError(
                        "scratchpad_reference_claimed",
                        "A claimed Scratchpad reference cannot be abandoned",
                        status_code=409,
                    )
                if any(
                    identity.ref_id == ref_id
                    for transaction in self.manifests.list_claim_transactions(
                        workspace_id,
                        draft_id,
                    )
                    for identity in transaction.claim.refs
                ):
                    raise ScratchpadError(
                        "scratchpad_reference_claimed",
                        "A Scratchpad reference with a pending claim cannot be abandoned",
                        status_code=409,
                    )
                if item.state == ScratchItemState.ABANDONED:
                    return item
                abandoned = ScratchDraftItem.model_validate(
                    {
                        **item.model_dump(),
                        "state": ScratchItemState.ABANDONED,
                        "updated_at": utc_now(),
                        "claimed_chat_id": None,
                    }
                )
                items = dict(manifest.items)
                items[ref_id] = abandoned
                updated = DraftScratchpadManifest(
                    **manifest.model_dump(exclude={"items", "updated_at"}),
                    items=items,
                    updated_at=utc_now(),
                )
                self.manifests.save_draft(updated)
                return abandoned
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc

    async def restore(
        self,
        workspace_id: str,
        draft_id: str,
        ref_id: str,
    ) -> ScratchDraftItem:
        """Reopen an abandoned draft item without touching its durable content.

        Renderer undo/redo can race a preceding soft-abandon request.  The
        transition is therefore idempotent for an already-open item, while a
        claimed item (including one reserved by an unfinalized claim journal)
        remains immutable.  Only manifest metadata changes here: committed
        blobs and provider locators are neither read nor rewritten.
        """

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        validate_draft_id(draft_id)
        validate_ref_id(ref_id)
        try:
            async with self._workspace_lock(workspace_id):
                manifest = self._load_draft_required(
                    workspace_id,
                    draft_id,
                    owner_id=owner_id,
                )
                item = manifest.items.get(ref_id)
                if item is None:
                    raise ScratchpadError(
                        "scratchpad_reference_not_found",
                        "Scratchpad reference not found",
                        status_code=404,
                    )
                if item.state == ScratchItemState.CLAIMED:
                    raise ScratchpadError(
                        "scratchpad_reference_claimed",
                        "A claimed Scratchpad reference cannot be restored",
                        status_code=409,
                    )
                if any(
                    identity.ref_id == ref_id
                    for transaction in self.manifests.list_claim_transactions(
                        workspace_id,
                        draft_id,
                    )
                    for identity in transaction.claim.refs
                ):
                    raise ScratchpadError(
                        "scratchpad_reference_claimed",
                        "A Scratchpad reference with a pending claim cannot be restored",
                        status_code=409,
                    )
                if item.state == ScratchItemState.OPEN:
                    return item
                restored = ScratchDraftItem.model_validate(
                    {
                        **item.model_dump(),
                        "state": ScratchItemState.OPEN,
                        "updated_at": utc_now(),
                        "claimed_chat_id": None,
                    }
                )
                items = dict(manifest.items)
                items[ref_id] = restored
                updated = DraftScratchpadManifest(
                    **manifest.model_dump(exclude={"items", "updated_at"}),
                    items=items,
                    updated_at=utc_now(),
                )
                self.manifests.save_draft(updated)
                return restored
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc

    async def list_provider_availability(
        self,
        workspace_id: str,
    ) -> list[ScratchpadProviderAvailability]:
        await self._require_workspace(workspace_id)
        providers = [
            ScratchpadProviderAvailability(
                provider_id="local",
                label="Local File",
                available=True,
                supported_types=[ScratchType.FILE, ScratchType.PASTE],
            ),
            ScratchpadProviderAvailability(
                provider_id="local_folder",
                label="Local Folder",
                available=True,
                supported_types=[ScratchType.FOLDER],
            ),
            ScratchpadProviderAvailability(
                provider_id="conversation",
                label="Previous Conversation",
                available=(
                    self.conversation_snapshot_resolver is not None
                    and self.conversation_catalog_resolver is not None
                ),
                supported_types=[ScratchType.CONVERSATION],
                reason=(
                    None
                    if self.conversation_snapshot_resolver is not None
                    and self.conversation_catalog_resolver is not None
                    else "provider_unavailable"
                ),
            ),
            ScratchpadProviderAvailability(
                provider_id="annotation",
                label="Annotation",
                available=True,
                supported_types=[ScratchType.ANNOTATION],
            ),
        ]
        if self.provider_availability_resolver is not None:
            providers.extend(await self.provider_availability_resolver(workspace_id))
        return providers
