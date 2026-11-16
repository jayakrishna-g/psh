"""Staging content the runtime renders: conversation transcripts and annotations."""

from __future__ import annotations

import hashlib
import uuid
from functools import partial
from pathlib import Path

import anyio
import anyio.to_thread

from local_runtime.persistence.artifact.artifact_store import ArtifactStore
from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.scratchpad.annotations import (
    annotation_display_name,
    render_annotation_markdown,
)
from local_runtime.scratchpad.contracts import ScratchpadError
from local_runtime.scratchpad.file_layout import (
    scratchpad_draft_item_path,
    scratchpad_transaction_path,
)
from local_runtime.scratchpad.manifest import ScratchpadManifestError
from local_runtime.scratchpad.schema import (
    AnnotationDescriptor,
    AnnotationTarget,
    ArtifactAnnotationTarget,
    DraftScratchpadManifest,
    LocalContentTarget,
    MessageAnnotationTarget,
    ScratchDraftItem,
    ScratchItemState,
    ScratchpadConversationCandidate,
    ScratchType,
    ScratchUploadTransaction,
    contains_ascii_control,
    format_scratch_token,
    utc_now,
)
from local_runtime.scratchpad.service_base import ScratchpadServiceBase
from local_runtime.scratchpad.validation import (
    manifest_error,
    normalize_display_name,
    validate_draft_id,
    validate_runtime_id,
)


class ScratchpadSnapshotStaging(ScratchpadServiceBase):
    """Stages runtime-rendered snapshots into a draft."""

    async def list_conversations(
        self,
        workspace_id: str,
        *,
        query: str | None = None,
        limit: int = 50,
    ) -> list[ScratchpadConversationCandidate]:
        """List current-user conversations stored by this Runtime."""

        await self._require_workspace(workspace_id)
        await self._current_owner_id()
        validate_runtime_id(workspace_id, "workspace")
        normalized_query = query.strip() if query is not None else None
        if normalized_query is not None and (
            not normalized_query
            or len(normalized_query) > 200
            or contains_ascii_control(normalized_query)
        ):
            raise ScratchpadError(
                "scratchpad_invalid_conversation_query",
                "Conversation search queries must contain 1-200 safe characters",
                status_code=422,
            )
        if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 50:
            raise ScratchpadError(
                "scratchpad_invalid_conversation_limit",
                "Conversation result limits must be between 1 and 50",
                status_code=422,
            )
        if self.conversation_catalog_resolver is None:
            raise ScratchpadError(
                "provider_unavailable",
                "Previous conversations are unavailable",
                status_code=503,
            )
        try:
            raw_candidates = await self.conversation_catalog_resolver(
                normalized_query,
                limit,
            )
            candidates = [
                ScratchpadConversationCandidate.model_validate(candidate)
                for candidate in raw_candidates
            ]
        except ScratchpadError:
            raise
        except Exception as exc:
            raise ScratchpadError(
                "scratchpad_conversation_unavailable",
                "Previous conversations could not be listed",
                status_code=503,
            ) from exc
        if len(candidates) > limit:
            raise ScratchpadError(
                "scratchpad_invalid_conversation_results",
                "Previous conversation results exceeded the requested limit",
                status_code=503,
            )
        return candidates

    async def stage_conversation(
        self,
        workspace_id: str,
        draft_id: str,
        *,
        source_chat_id: str,
    ) -> ScratchDraftItem:
        """Snapshot one authenticated same-Runtime conversation as Markdown."""

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        validate_draft_id(draft_id)
        source_chat_id = validate_runtime_id(source_chat_id, "chat")
        if self.conversation_snapshot_resolver is None:
            raise ScratchpadError(
                "provider_unavailable",
                "Previous conversations are unavailable",
                status_code=503,
            )

        await self._reconcile_draft(workspace_id, draft_id, owner_id=owner_id)
        await self._require_chat_owner_on_runtime(source_chat_id, owner_id)
        try:
            snapshot = await self.conversation_snapshot_resolver(
                workspace_id,
                source_chat_id,
            )
        except ScratchpadError:
            raise
        except (KeyError, LookupError) as exc:
            raise ScratchpadError(
                "scratchpad_chat_not_found",
                "Previous conversation not found",
                status_code=404,
            ) from exc
        except Exception as exc:
            raise ScratchpadError(
                "scratchpad_conversation_unavailable",
                "Previous conversation could not be attached",
                status_code=409,
            ) from exc

        if not isinstance(snapshot.content, bytes):
            raise ScratchpadError(
                "scratchpad_invalid_conversation",
                "Previous conversation snapshot is invalid",
                status_code=409,
            )
        size_bytes = len(snapshot.content)
        if size_bytes > self.limits.max_item_bytes:
            raise ScratchpadError(
                "scratchpad_item_too_large",
                f"Scratchpad items are limited to {self.limits.max_item_bytes} bytes",
                status_code=413,
            )

        display_name = normalize_display_name(
            snapshot.display_name,
            fallback="Previous conversation",
        )
        sha256 = hashlib.sha256(snapshot.content).hexdigest()
        ref_id = f"ref_{uuid.uuid4().hex}"
        part_path = scratchpad_transaction_path(
            self.data_root,
            workspace_id,
            draft_id,
            ref_id,
        )
        final_path = scratchpad_draft_item_path(
            self.data_root,
            workspace_id,
            draft_id,
            ref_id,
        )
        transaction_recorded = False

        async with self.manifests.lock_draft_upload(workspace_id, draft_id):
            try:
                async with self._workspace_lock(workspace_id):
                    manifest = self._load_draft_required(
                        workspace_id,
                        draft_id,
                        owner_id=owner_id,
                    )
                    existing = next(
                        (
                            candidate
                            for candidate in manifest.items.values()
                            if candidate.state == ScratchItemState.OPEN
                            and candidate.scratch_type == ScratchType.CONVERSATION
                            and isinstance(candidate.target, LocalContentTarget)
                            and candidate.target.sha256 == sha256
                        ),
                        None,
                    )
                    # An ambiguous client retry may arrive after the first
                    # request committed but before its response was observed.
                    # Content identity makes that retry idempotent without
                    # persisting the source Chat ID in the draft manifest.
                    if existing is not None:
                        return existing
                    self._validate_draft_capacity(manifest, incoming_bytes=size_bytes)

                async with await anyio.open_file(part_path, "xb") as output:
                    await output.write(snapshot.content)

                target = LocalContentTarget(
                    content_id=f"sha256:{sha256}",
                    media_type="text/markdown",
                    size_bytes=size_bytes,
                    sha256=sha256,
                )
                item = ScratchDraftItem(
                    scratch_type=ScratchType.CONVERSATION,
                    ref_id=ref_id,
                    token=format_scratch_token(ScratchType.CONVERSATION, ref_id),
                    provider_id="conversation",
                    display_name=display_name,
                    target=target,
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
            except BaseException as exc:
                part_path.unlink(missing_ok=True)
                if transaction_recorded and not final_path.exists():
                    self.manifests.discard_upload_transaction(
                        workspace_id,
                        draft_id,
                        ref_id,
                    )
                if isinstance(exc, ScratchpadManifestError):
                    raise manifest_error(exc) from exc
                raise

    async def stage_annotation(
        self,
        workspace_id: str,
        draft_id: str,
        *,
        comment: str,
        target: AnnotationTarget,
        quoted_text: str,
    ) -> ScratchDraftItem:
        """Stage a user comment and immutable target snapshot as Markdown."""

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        validate_draft_id(draft_id)
        await self._reconcile_draft(workspace_id, draft_id, owner_id=owner_id)

        normalized_comment = comment.strip()
        if not normalized_comment or len(normalized_comment) > 8_000 or "\x00" in comment:
            raise ScratchpadError(
                "scratchpad_invalid_annotation",
                "Annotation comments must contain 1-8000 characters",
                status_code=422,
            )
        if len(quoted_text) > 262_144 or "\x00" in quoted_text:
            raise ScratchpadError(
                "scratchpad_invalid_annotation",
                "Annotation target snapshots are too large",
                status_code=422,
            )
        if isinstance(target, MessageAnnotationTarget):
            await self._require_chat_owner_on_runtime(target.chat_id, owner_id)
        artifact_path: Path | None = None
        if isinstance(target, ArtifactAnnotationTarget):
            # Artifact files live in this data dir, outside every workspace;
            # name the file so the agent can edit it.
            artifact = await anyio.to_thread.run_sync(
                partial(ArtifactStore(self.data_root).get, target.artifact_id, with_content=False)
            )
            if artifact is None:
                raise ScratchpadError(
                    "scratchpad_invalid_annotation",
                    "The annotated artifact no longer exists",
                    status_code=422,
                )
            artifact_path = artifact.path

        quote_bytes = quoted_text.encode("utf-8")
        descriptor = AnnotationDescriptor(
            comment=normalized_comment,
            target=target,
            quote_sha256=hashlib.sha256(quote_bytes).hexdigest(),
            quote_preview=quoted_text[:500],
        )
        content = render_annotation_markdown(
            descriptor, quoted_text, artifact_path=artifact_path
        ).encode("utf-8")
        size_bytes = len(content)
        if size_bytes > self.limits.max_item_bytes:
            raise ScratchpadError(
                "scratchpad_item_too_large",
                f"Scratchpad items are limited to {self.limits.max_item_bytes} bytes",
                status_code=413,
            )

        sha256 = hashlib.sha256(content).hexdigest()
        ref_id = f"ref_{uuid.uuid4().hex}"
        display_name = annotation_display_name(target, artifact_path=artifact_path)
        part_path = scratchpad_transaction_path(
            self.data_root,
            workspace_id,
            draft_id,
            ref_id,
        )
        final_path = scratchpad_draft_item_path(
            self.data_root,
            workspace_id,
            draft_id,
            ref_id,
        )
        transaction_recorded = False

        async with self.manifests.lock_draft_upload(workspace_id, draft_id):
            try:
                async with self._workspace_lock(workspace_id):
                    manifest = self._load_draft_required(
                        workspace_id,
                        draft_id,
                        owner_id=owner_id,
                    )
                    existing = next(
                        (
                            candidate
                            for candidate in manifest.items.values()
                            if candidate.state == ScratchItemState.OPEN
                            and candidate.scratch_type == ScratchType.ANNOTATION
                            and isinstance(candidate.target, LocalContentTarget)
                            and candidate.target.sha256 == sha256
                            and candidate.annotation == descriptor
                        ),
                        None,
                    )
                    if existing is not None:
                        return existing
                    self._validate_draft_capacity(manifest, incoming_bytes=size_bytes)

                async with await anyio.open_file(part_path, "xb") as output:
                    await output.write(content)

                content_target = LocalContentTarget(
                    content_id=f"sha256:{sha256}",
                    media_type="text/markdown",
                    size_bytes=size_bytes,
                    sha256=sha256,
                )
                item = ScratchDraftItem(
                    scratch_type=ScratchType.ANNOTATION,
                    ref_id=ref_id,
                    token=format_scratch_token(ScratchType.ANNOTATION, ref_id),
                    provider_id="annotation",
                    display_name=display_name,
                    target=content_target,
                    annotation=descriptor,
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
            except BaseException as exc:
                part_path.unlink(missing_ok=True)
                if transaction_recorded and not final_path.exists():
                    self.manifests.discard_upload_transaction(
                        workspace_id,
                        draft_id,
                        ref_id,
                    )
                if isinstance(exc, ScratchpadManifestError):
                    raise manifest_error(exc) from exc
                raise
