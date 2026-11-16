"""Claiming a draft's references into a Chat: a journaled two-phase transaction."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from functools import partial
from pathlib import Path

import anyio
import anyio.to_thread

from local_runtime.scratchpad.claim_records import (
    chat_item_matches,
    make_claim_id,
    project_pending_chat,
    require_no_pending_claim,
    validate_claim_identity,
)
from local_runtime.scratchpad.content_files import (
    agent_filename,
    canonical_directory,
    install_immutable,
    require_regular_file,
    sha256_file,
)
from local_runtime.scratchpad.contracts import ScratchpadError
from local_runtime.scratchpad.file_layout import (
    chat_scratchpad_dir,
    chat_scratchpad_inputs_dir,
    chat_scratchpad_object_path,
    scratchpad_draft_item_path,
)
from local_runtime.scratchpad.manifest import ScratchpadManifestError
from local_runtime.scratchpad.schema import (
    ChatScratchpadManifest,
    DraftScratchpadManifest,
    LocalContentTarget,
    LocalPathTarget,
    ScratchChatItem,
    ScratchClaim,
    ScratchClaimTransaction,
    ScratchDraftItem,
    ScratchItemState,
    ScratchRefInput,
    utc_now,
)
from local_runtime.scratchpad.service_base import ScratchpadServiceBase
from local_runtime.scratchpad.validation import (
    manifest_error,
    normalize_ref_inputs,
    ref_payload,
    require_owner,
    same_ref,
    validate_draft_id,
    validate_runtime_id,
    validate_submission_id,
    validate_user_message_id,
)


class ScratchpadClaims(ScratchpadServiceBase):
    """Claims draft references into a Chat, recoverably."""

    async def claim(
        self,
        draft_id: str,
        workspace_id: str,
        chat_id: str,
        refs: list[ScratchRefInput],
        *,
        user_message_id: str,
        submission_id: str | None = None,
    ) -> ChatScratchpadManifest:
        """Durably reserve selected references for one future user message.

        The journal is the reservation.  Draft and Chat manifests stay
        unchanged until :meth:`finalize_claim` runs after the exact user
        message and its structured sidecar have been atomically persisted.
        """

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        chat_id = validate_runtime_id(chat_id, "chat")
        validate_draft_id(draft_id)
        await self._require_chat_owner(workspace_id, chat_id, owner_id)
        draft_snapshot = await self._reconcile_draft(
            workspace_id,
            draft_id,
            owner_id=owner_id,
        )
        normalized_refs = normalize_ref_inputs(refs)
        user_message_id = validate_user_message_id(user_message_id)
        submission_id = validate_submission_id(submission_id)
        if self.external_reference_authorizer is not None:
            external_items = tuple(
                item
                for requested in normalized_refs
                if (
                    item := self._draft_item_for_ref(draft_snapshot, requested)
                ).scratch_type.is_external
            )
            if external_items:
                # Provider policy may require current-user authentication, so
                # run it outside the filesystem lock. The transaction below
                # revalidates every immutable typed ref.
                await self.external_reference_authorizer(
                    workspace_id,
                    chat_id,
                    external_items,
                )

        try:
            async with self._workspace_lock(workspace_id):
                draft = self._load_draft_required(
                    workspace_id,
                    draft_id,
                    owner_id=owner_id,
                )
                self._ensure_chat_dirs(workspace_id, chat_id)
                chat = self.manifests.load_chat(workspace_id, chat_id)
                if chat is None:
                    chat = ChatScratchpadManifest(
                        workspace_id=workspace_id,
                        chat_id=chat_id,
                        owner_id=owner_id,
                    )
                else:
                    require_owner(chat.owner_id, owner_id, resource="Chat")

                claim_id = make_claim_id(
                    draft_id=draft_id,
                    chat_id=chat_id,
                    refs=normalized_refs,
                    user_message_id=user_message_id,
                    submission_id=submission_id,
                )
                existing_claim = chat.claims.get(claim_id)
                if existing_claim is not None:
                    validate_claim_identity(
                        existing_claim,
                        draft_id=draft_id,
                        refs=normalized_refs,
                        user_message_id=user_message_id,
                        submission_id=submission_id,
                    )
                    return chat

                pending_transactions = self.manifests.list_claim_transactions(
                    workspace_id,
                    draft_id,
                )
                existing_transaction = next(
                    (
                        transaction
                        for transaction in pending_transactions
                        if transaction.claim.claim_id == claim_id
                    ),
                    None,
                )
                if existing_transaction is not None:
                    self._validate_pending_claim_identity(
                        existing_transaction,
                        workspace_id=workspace_id,
                        draft_id=draft_id,
                        chat_id=chat_id,
                        owner_id=owner_id,
                        refs=normalized_refs,
                        user_message_id=user_message_id,
                        submission_id=submission_id,
                    )
                    return project_pending_chat(chat, existing_transaction)

                require_no_pending_claim(pending_transactions, normalized_refs)

                chat_refs = dict(chat.references)
                prior_draft_items: dict[str, ScratchDraftItem] = {}
                prior_references: dict[str, ScratchChatItem | None] = {}
                for requested in normalized_refs:
                    item = self._claimable_item(draft, requested, chat_id)

                    agent_path: str | None = None
                    if isinstance(item.target, LocalContentTarget):
                        agent_path = await anyio.to_thread.run_sync(
                            partial(
                                self._snapshot_local_item,
                                workspace_id=workspace_id,
                                draft_id=draft_id,
                                chat_id=chat_id,
                                item=item,
                            )
                        )
                    elif isinstance(item.target, LocalPathTarget):
                        await anyio.to_thread.run_sync(
                            partial(
                                canonical_directory,
                                item.target.canonical_path,
                                code="scratchpad_folder_unavailable",
                                expected=Path(item.target.canonical_path),
                            )
                        )

                    existing = chat_refs.get(item.ref_id)
                    prior_draft_items[item.ref_id] = item
                    prior_references[item.ref_id] = existing
                    message_ids = list(existing.message_ids) if existing is not None else []
                    if user_message_id not in message_ids:
                        message_ids.append(user_message_id)
                    chat_item = ScratchChatItem(
                        **ref_payload(item),
                        state=ScratchItemState.CLAIMED,
                        source_draft_id=draft_id,
                        agent_path=agent_path,
                        message_ids=message_ids,
                        created_at=existing.created_at if existing is not None else utc_now(),
                        updated_at=utc_now(),
                    )
                    if existing is not None:
                        if (
                            not same_ref(existing, chat_item)
                            or existing.agent_path != chat_item.agent_path
                            or existing.source_draft_id != draft_id
                        ):
                            raise ScratchpadError(
                                "scratchpad_reference_conflict",
                                "Chat already contains different metadata for this reference ID",
                                status_code=409,
                            )
                    chat_refs[item.ref_id] = chat_item

                claim = ScratchClaim(
                    claim_id=claim_id,
                    source_draft_id=draft_id,
                    refs=normalized_refs,
                    user_message_id=user_message_id,
                    submission_id=submission_id,
                )
                transaction = ScratchClaimTransaction(
                    workspace_id=workspace_id,
                    draft_id=draft_id,
                    chat_id=chat_id,
                    owner_id=owner_id,
                    chat_created_at=chat.created_at,
                    claim=claim,
                    references={ref.ref_id: chat_refs[ref.ref_id] for ref in claim.refs},
                    prior_draft_items=prior_draft_items,
                    prior_references=prior_references,
                )
                self.manifests.save_claim_transaction(transaction)
                return project_pending_chat(chat, transaction)
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc

    async def check_claimable(
        self,
        workspace_id: str,
        draft_id: str,
        chat_id: str,
        refs: list[ScratchRefInput],
    ) -> None:
        """Raise the error ``claim`` would raise for these references, if any.

        Read-only: it reserves nothing, reconciles no uploads and takes no
        locks, so a caller can ask while an upload or claim is in flight. The
        real ``claim`` still decides; this only lets a caller refuse early.
        """
        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        chat_id = validate_runtime_id(chat_id, "chat")
        validate_draft_id(draft_id)
        normalized_refs = normalize_ref_inputs(refs)
        try:
            draft = self._load_draft_required(workspace_id, draft_id, owner_id=owner_id)
            pending_transactions = self.manifests.list_claim_transactions(workspace_id, draft_id)
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc
        require_no_pending_claim(pending_transactions, normalized_refs)
        for requested in normalized_refs:
            self._claimable_item(draft, requested, chat_id)

    def _claimable_item(
        self, draft: DraftScratchpadManifest, requested: ScratchRefInput, chat_id: str
    ) -> ScratchDraftItem:
        """The draft item for a reference, if this Chat may claim it."""
        item = self._draft_item_for_ref(draft, requested)
        if item.state == ScratchItemState.ABANDONED:
            raise ScratchpadError(
                "scratchpad_reference_abandoned",
                "Abandoned Scratchpad references cannot be claimed",
                status_code=409,
            )
        if item.state == ScratchItemState.CLAIMED and item.claimed_chat_id != chat_id:
            raise ScratchpadError(
                "scratchpad_reference_claimed",
                "Scratchpad reference has already been claimed by another Chat",
                status_code=409,
            )
        return item

    def _draft_item_for_ref(
        self,
        manifest: DraftScratchpadManifest,
        requested: ScratchRefInput,
    ) -> ScratchDraftItem:
        item = manifest.items.get(requested.ref_id)
        if item is None:
            raise ScratchpadError(
                "scratchpad_reference_not_found",
                "Scratchpad reference not found in the selected draft",
                status_code=404,
            )
        if item.scratch_type != requested.scratch_type:
            raise ScratchpadError(
                "scratch_reference_mismatch",
                "Scratchpad token type does not match its manifest reference",
                status_code=409,
            )
        return item

    def _snapshot_local_item(
        self,
        *,
        workspace_id: str,
        draft_id: str,
        chat_id: str,
        item: ScratchDraftItem,
    ) -> str:
        assert isinstance(item.target, LocalContentTarget)
        source = scratchpad_draft_item_path(
            self.data_root,
            workspace_id,
            draft_id,
            item.ref_id,
        )
        require_regular_file(source, code="scratchpad_content_missing")
        if source.stat().st_size != item.target.size_bytes:
            raise ScratchpadError(
                "scratchpad_content_corrupt",
                "Scratchpad content size does not match its manifest",
                status_code=409,
            )
        if sha256_file(source) != item.target.sha256:
            raise ScratchpadError(
                "scratchpad_content_corrupt",
                "Scratchpad content hash does not match its manifest",
                status_code=409,
            )

        object_path = chat_scratchpad_object_path(
            self.data_root,
            workspace_id,
            chat_id,
            item.target.sha256,
        )
        install_immutable(source, object_path, sha256=item.target.sha256)
        input_path = chat_scratchpad_inputs_dir(
            self.data_root,
            workspace_id,
            chat_id,
        ) / agent_filename(
            item.ref_id,
            item.display_name,
            item.target.media_type,
        )
        install_immutable(object_path, input_path, sha256=item.target.sha256)
        root = chat_scratchpad_dir(self.data_root, workspace_id, chat_id)
        return input_path.relative_to(root).as_posix()

    async def finalize_claim(
        self,
        draft_id: str,
        workspace_id: str,
        chat_id: str,
        refs: list[ScratchRefInput],
        *,
        user_message_id: str,
        submission_id: str | None = None,
    ) -> ChatScratchpadManifest:
        """Install one reserved claim after its user-message line is durable."""

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        chat_id = validate_runtime_id(chat_id, "chat")
        validate_draft_id(draft_id)
        await self._require_chat_owner(workspace_id, chat_id, owner_id)
        normalized_refs = normalize_ref_inputs(refs)
        user_message_id = validate_user_message_id(user_message_id)
        submission_id = validate_submission_id(submission_id)
        claim_id = make_claim_id(
            draft_id=draft_id,
            chat_id=chat_id,
            refs=normalized_refs,
            user_message_id=user_message_id,
            submission_id=submission_id,
        )
        try:
            async with self._workspace_lock(workspace_id):
                transaction = self.manifests.load_claim_transaction(
                    workspace_id,
                    draft_id,
                    claim_id,
                )
                if transaction is None:
                    chat = self.manifests.load_chat(workspace_id, chat_id)
                    if chat is not None and claim_id in chat.claims:
                        require_owner(chat.owner_id, owner_id, resource="Chat")
                        validate_claim_identity(
                            chat.claims[claim_id],
                            draft_id=draft_id,
                            refs=normalized_refs,
                            user_message_id=user_message_id,
                            submission_id=submission_id,
                        )
                        return chat
                    raise ScratchpadError(
                        "scratchpad_claim_not_found",
                        "Scratchpad claim reservation not found",
                        status_code=409,
                    )
                self._validate_pending_claim_identity(
                    transaction,
                    workspace_id=workspace_id,
                    draft_id=draft_id,
                    chat_id=chat_id,
                    owner_id=owner_id,
                    refs=normalized_refs,
                    user_message_id=user_message_id,
                    submission_id=submission_id,
                )
                draft = self._load_draft_required(
                    workspace_id,
                    draft_id,
                    owner_id=owner_id,
                )
                return self._finalize_claim_transaction(
                    draft,
                    transaction,
                    owner_id=owner_id,
                )
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc

    async def rollback_claim(
        self,
        draft_id: str,
        workspace_id: str,
        chat_id: str,
        refs: list[ScratchRefInput],
        *,
        user_message_id: str,
        submission_id: str | None = None,
    ) -> None:
        """Roll back an uncommitted reservation without deleting content bytes."""

        await self._require_workspace(workspace_id)
        owner_id = await self._current_owner_id()
        workspace_id = validate_runtime_id(workspace_id, "workspace")
        chat_id = validate_runtime_id(chat_id, "chat")
        validate_draft_id(draft_id)
        await self._require_chat_owner(workspace_id, chat_id, owner_id)
        normalized_refs = normalize_ref_inputs(refs)
        user_message_id = validate_user_message_id(user_message_id)
        submission_id = validate_submission_id(submission_id)
        claim_id = make_claim_id(
            draft_id=draft_id,
            chat_id=chat_id,
            refs=normalized_refs,
            user_message_id=user_message_id,
            submission_id=submission_id,
        )
        try:
            async with self._workspace_lock(workspace_id):
                transaction = self.manifests.load_claim_transaction(
                    workspace_id,
                    draft_id,
                    claim_id,
                )
                if transaction is None:
                    return
                self._validate_pending_claim_identity(
                    transaction,
                    workspace_id=workspace_id,
                    draft_id=draft_id,
                    chat_id=chat_id,
                    owner_id=owner_id,
                    refs=normalized_refs,
                    user_message_id=user_message_id,
                    submission_id=submission_id,
                )
                self._rollback_claim_transaction(transaction)
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc

    async def recover_pending_claims(
        self,
        message_exists: Callable[[str, str, str], Awaitable[bool]],
    ) -> tuple[int, int]:
        """Resolve pending claim journals before the runtime accepts turns.

        A journal whose associated user-message line exists is finalized.  A
        journal without that line is rolled back to its captured prior
        manifests.  The operation deliberately bypasses live auth identity:
        every journal, draft, and Chat snapshot is still ownership-validated
        against the durable owner recorded when the reservation was created.
        """

        finalized = 0
        rolled_back = 0
        try:
            snapshots = self.manifests.list_all_claim_transactions()
            for snapshot in snapshots:
                async with self._workspace_lock(snapshot.workspace_id):
                    transaction = self.manifests.load_claim_transaction(
                        snapshot.workspace_id,
                        snapshot.draft_id,
                        snapshot.claim.claim_id,
                    )
                    if transaction is None:
                        continue
                    if transaction != snapshot:
                        raise ScratchpadError(
                            "scratchpad_claim_conflict",
                            "Scratchpad claim journal changed during startup recovery",
                            status_code=409,
                        )
                    committed = await message_exists(
                        transaction.workspace_id,
                        transaction.chat_id,
                        transaction.claim.user_message_id,
                    )
                    if committed:
                        draft = self._load_draft_required(
                            transaction.workspace_id,
                            transaction.draft_id,
                            owner_id=transaction.owner_id,
                        )
                        self._finalize_claim_transaction(
                            draft,
                            transaction,
                            owner_id=transaction.owner_id,
                        )
                        finalized += 1
                    else:
                        self._rollback_claim_transaction(transaction)
                        rolled_back += 1
            return finalized, rolled_back
        except ScratchpadManifestError as exc:
            raise manifest_error(exc) from exc

    def _finalize_claim_transaction(
        self,
        draft: DraftScratchpadManifest,
        transaction: ScratchClaimTransaction,
        *,
        owner_id: str,
    ) -> ChatScratchpadManifest:
        """Idempotently install one message-backed cross-manifest claim."""

        if (
            transaction.workspace_id != draft.workspace_id
            or transaction.draft_id != draft.draft_id
            or transaction.owner_id != owner_id
        ):
            raise ScratchpadError(
                "scratchpad_transaction_mismatch",
                "Scratchpad claim transaction ownership is invalid",
                status_code=409,
            )
        require_owner(draft.owner_id, owner_id, resource="draft")
        self._ensure_chat_dirs(draft.workspace_id, transaction.chat_id)
        chat = self.manifests.load_chat(draft.workspace_id, transaction.chat_id)
        if chat is None:
            chat = ChatScratchpadManifest(
                workspace_id=draft.workspace_id,
                chat_id=transaction.chat_id,
                owner_id=owner_id,
                created_at=transaction.chat_created_at,
                updated_at=transaction.chat_created_at,
            )
        else:
            require_owner(chat.owner_id, owner_id, resource="Chat")

        existing_claim = chat.claims.get(transaction.claim.claim_id)
        if existing_claim is not None and existing_claim != transaction.claim:
            raise ScratchpadError(
                "scratchpad_claim_conflict",
                "Scratchpad recovery found conflicting claim metadata",
                status_code=409,
            )

        draft_items = dict(draft.items)
        chat_refs = dict(chat.references)
        draft_changed = False
        chat_changed = existing_claim is None
        for identity in transaction.claim.refs:
            draft_item = self._draft_item_for_ref(draft, identity)
            if draft_item.state == ScratchItemState.ABANDONED:
                raise ScratchpadError(
                    "scratchpad_reference_abandoned",
                    "Scratchpad recovery found an abandoned claimed reference",
                    status_code=409,
                )
            if (
                draft_item.state == ScratchItemState.CLAIMED
                and draft_item.claimed_chat_id != transaction.chat_id
            ):
                raise ScratchpadError(
                    "scratchpad_reference_claimed",
                    "Scratchpad recovery found a reference claimed by another Chat",
                    status_code=409,
                )

            intended = transaction.references[identity.ref_id]
            if not same_ref(draft_item, intended):
                raise ScratchpadError(
                    "scratchpad_reference_conflict",
                    "Scratchpad recovery found changed reference metadata",
                    status_code=409,
                )
            if draft_item.state != ScratchItemState.CLAIMED:
                draft_items[identity.ref_id] = ScratchDraftItem.model_validate(
                    {
                        **draft_item.model_dump(),
                        "state": ScratchItemState.CLAIMED,
                        "claimed_chat_id": transaction.chat_id,
                        "updated_at": utc_now(),
                    }
                )
                draft_changed = True

            existing = chat_refs.get(identity.ref_id)
            if existing is not None:
                if (
                    existing.state != ScratchItemState.CLAIMED
                    or not same_ref(existing, intended)
                    or existing.agent_path != intended.agent_path
                    or existing.source_draft_id != transaction.draft_id
                ):
                    raise ScratchpadError(
                        "scratchpad_reference_conflict",
                        "Scratchpad recovery found conflicting Chat metadata",
                        status_code=409,
                    )
                message_ids = list(existing.message_ids)
                for message_id in intended.message_ids:
                    if message_id not in message_ids:
                        message_ids.append(message_id)
                if message_ids != existing.message_ids:
                    chat_refs[identity.ref_id] = existing.model_copy(
                        update={"message_ids": message_ids, "updated_at": utc_now()}
                    )
                    chat_changed = True
                continue
            chat_refs[identity.ref_id] = intended
            chat_changed = True

        claims = dict(chat.claims)
        claims[transaction.claim.claim_id] = transaction.claim
        updated_draft = draft
        if draft_changed:
            updated_draft = DraftScratchpadManifest(
                **draft.model_dump(exclude={"items", "updated_at"}),
                items=draft_items,
                updated_at=utc_now(),
            )
            # The journal remains authoritative until both manifests land.
            # Draft-first prevents a competing Chat from observing the item as
            # open during recovery from a Chat-manifest write failure.
            self.manifests.save_draft(updated_draft)

        updated_chat = chat
        if chat_changed:
            updated_chat = ChatScratchpadManifest(
                **chat.model_dump(exclude={"references", "claims", "updated_at"}),
                references=chat_refs,
                claims=claims,
                updated_at=utc_now(),
            )
            self.manifests.save_chat(updated_chat)

        self.manifests.discard_claim_transaction(
            transaction.workspace_id,
            transaction.draft_id,
            transaction.claim.claim_id,
        )
        return updated_chat

    def _rollback_claim_transaction(
        self,
        transaction: ScratchClaimTransaction,
    ) -> None:
        """Restore only metadata touched by ``transaction`` and drop its journal."""

        draft = self._load_draft_required(
            transaction.workspace_id,
            transaction.draft_id,
            owner_id=transaction.owner_id,
        )
        chat = self.manifests.load_chat(
            transaction.workspace_id,
            transaction.chat_id,
        )
        if chat is not None:
            require_owner(chat.owner_id, transaction.owner_id, resource="Chat")

        draft_items = dict(draft.items)
        draft_changed = False
        chat_refs = dict(chat.references) if chat is not None else {}
        claims = dict(chat.claims) if chat is not None else {}
        chat_changed = False

        for identity in transaction.claim.refs:
            prior_draft = transaction.prior_draft_items[identity.ref_id]
            current_draft = self._draft_item_for_ref(draft, identity)
            if current_draft != prior_draft:
                if not (
                    same_ref(current_draft, prior_draft)
                    and current_draft.state == ScratchItemState.CLAIMED
                    and current_draft.claimed_chat_id == transaction.chat_id
                ):
                    raise ScratchpadError(
                        "scratchpad_claim_conflict",
                        "Scratchpad rollback found changed draft metadata",
                        status_code=409,
                    )
                draft_items[identity.ref_id] = prior_draft
                draft_changed = True

            prior_reference = transaction.prior_references[identity.ref_id]
            current_reference = chat_refs.get(identity.ref_id)
            if current_reference == prior_reference:
                continue
            intended = transaction.references[identity.ref_id]
            if current_reference is None or not chat_item_matches(
                current_reference,
                intended,
            ):
                raise ScratchpadError(
                    "scratchpad_claim_conflict",
                    "Scratchpad rollback found changed Chat reference metadata",
                    status_code=409,
                )
            if prior_reference is None:
                chat_refs.pop(identity.ref_id, None)
            else:
                chat_refs[identity.ref_id] = prior_reference
            chat_changed = True

        existing_claim = claims.get(transaction.claim.claim_id)
        if existing_claim is not None:
            if existing_claim != transaction.claim:
                raise ScratchpadError(
                    "scratchpad_claim_conflict",
                    "Scratchpad rollback found conflicting claim metadata",
                    status_code=409,
                )
            claims.pop(transaction.claim.claim_id)
            chat_changed = True

        if draft_changed:
            self.manifests.save_draft(
                DraftScratchpadManifest(
                    **draft.model_dump(exclude={"items", "updated_at"}),
                    items=draft_items,
                    updated_at=utc_now(),
                )
            )
        if chat is not None and chat_changed:
            self.manifests.save_chat(
                ChatScratchpadManifest(
                    **chat.model_dump(exclude={"references", "claims", "updated_at"}),
                    references=chat_refs,
                    claims=claims,
                    updated_at=utc_now(),
                )
            )
        self.manifests.discard_claim_transaction(
            transaction.workspace_id,
            transaction.draft_id,
            transaction.claim.claim_id,
        )

    def _validate_pending_claim_identity(
        self,
        transaction: ScratchClaimTransaction,
        *,
        workspace_id: str,
        draft_id: str,
        chat_id: str,
        owner_id: str,
        refs: list[ScratchRefInput],
        user_message_id: str,
        submission_id: str | None,
    ) -> None:
        if (
            transaction.workspace_id != workspace_id
            or transaction.draft_id != draft_id
            or transaction.chat_id != chat_id
            or transaction.owner_id != owner_id
        ):
            raise ScratchpadError(
                "scratchpad_transaction_mismatch",
                "Scratchpad claim transaction ownership is invalid",
                status_code=409,
            )
        validate_claim_identity(
            transaction.claim,
            draft_id=draft_id,
            refs=refs,
            user_message_id=user_message_id,
            submission_id=submission_id,
        )
