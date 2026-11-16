"""Validated, atomic JSON manifest persistence for Scratchpad."""

from __future__ import annotations

import os
import uuid
from contextlib import AbstractAsyncContextManager
from pathlib import Path
from typing import Protocol, Self, TypeVar

from filelock import AsyncFileLock
from pydantic import ValidationError

from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.scratchpad.file_layout import (
    chat_scratchpad_manifest_path,
    scratchpad_claim_transaction_manifest_path,
    scratchpad_draft_manifest_path,
    scratchpad_draft_transactions_dir,
    scratchpad_draft_upload_lock_path,
    scratchpad_transaction_manifest_path,
    workspace_scratchpad_lock_path,
)
from local_runtime.scratchpad.schema import (
    ChatScratchpadManifest,
    DraftScratchpadManifest,
    ScratchClaimTransaction,
    ScratchUploadTransaction,
)
from local_runtime.scratchpad.storage import (
    ensure_storage_directory,
    require_regular_storage_file,
    storage_path,
)


class ManifestModel(Protocol):
    @classmethod
    def model_validate_json(cls, json_data: str | bytes | bytearray) -> Self: ...


ModelT = TypeVar("ModelT", bound=ManifestModel)


class ScratchpadManifestError(RuntimeError):
    """A durable manifest exists but cannot be read as a valid manifest."""


class ScratchpadManifestRepository:
    """Filesystem repository with workspace and per-draft upload locks."""

    def __init__(self, data_root: Path, *, lock_timeout_seconds: float = 15.0) -> None:
        self.data_root = storage_path(data_root)
        self.lock_timeout_seconds = lock_timeout_seconds

    def lock_workspace(self, workspace_id: str) -> AsyncFileLock:
        lock_path = workspace_scratchpad_lock_path(self.data_root, workspace_id)
        ensure_storage_directory(lock_path.parent)
        return AsyncFileLock(
            str(lock_path),
            timeout=self.lock_timeout_seconds,
        )

    def lock_draft_upload(
        self,
        workspace_id: str,
        draft_id: str,
    ) -> AbstractAsyncContextManager[AsyncFileLock]:
        """Serialize upload admission across tasks, services, and processes.

        Drafts have no physical deletion in this feature, so the path is safe
        after the caller has verified the durable manifest exists. Waiting is
        asynchronous and cancellation-aware.
        """

        lock_path = scratchpad_draft_upload_lock_path(
            self.data_root,
            workspace_id,
            draft_id,
        )
        return AsyncFileLock(str(lock_path), timeout=-1)

    def load_draft(
        self,
        workspace_id: str,
        draft_id: str,
    ) -> DraftScratchpadManifest | None:
        path = scratchpad_draft_manifest_path(self.data_root, workspace_id, draft_id)
        return self._load(path, DraftScratchpadManifest)

    def save_draft(self, manifest: DraftScratchpadManifest) -> None:
        path = scratchpad_draft_manifest_path(
            self.data_root,
            manifest.workspace_id,
            manifest.draft_id,
        )
        self._atomic_write(path, manifest.model_dump_json(indent=2, exclude_none=True))

    def list_upload_transactions(
        self,
        workspace_id: str,
        draft_id: str,
    ) -> list[ScratchUploadTransaction]:
        directory = scratchpad_draft_transactions_dir(
            self.data_root,
            workspace_id,
            draft_id,
        )
        transactions: list[ScratchUploadTransaction] = []
        for path in sorted(directory.glob("ref_*.json")):
            transaction = self._load(path, ScratchUploadTransaction)
            if transaction is not None:
                if path.stem != transaction.item.ref_id:
                    raise ScratchpadManifestError(
                        f"Scratchpad transaction filename does not match payload: {path}"
                    )
                transactions.append(transaction)
        return transactions

    def save_upload_transaction(self, transaction: ScratchUploadTransaction) -> None:
        path = scratchpad_transaction_manifest_path(
            self.data_root,
            transaction.workspace_id,
            transaction.draft_id,
            transaction.item.ref_id,
        )
        self._atomic_write(
            path,
            transaction.model_dump_json(indent=2, exclude_none=True),
        )

    def discard_upload_transaction(
        self,
        workspace_id: str,
        draft_id: str,
        ref_id: str,
    ) -> None:
        """Discard commit metadata after success or a proven failed upload."""

        scratchpad_transaction_manifest_path(
            self.data_root,
            workspace_id,
            draft_id,
            ref_id,
        ).unlink(missing_ok=True)

    def list_claim_transactions(
        self,
        workspace_id: str,
        draft_id: str,
    ) -> list[ScratchClaimTransaction]:
        directory = scratchpad_draft_transactions_dir(
            self.data_root,
            workspace_id,
            draft_id,
        )
        transactions: list[ScratchClaimTransaction] = []
        for path in sorted(directory.glob("claim_*.json")):
            transaction = self._load(path, ScratchClaimTransaction)
            if transaction is not None:
                if path.stem != transaction.claim.claim_id:
                    raise ScratchpadManifestError(
                        f"Scratchpad claim transaction filename does not match payload: {path}"
                    )
                transactions.append(transaction)
        return transactions

    def load_claim_transaction(
        self,
        workspace_id: str,
        draft_id: str,
        claim_id: str,
    ) -> ScratchClaimTransaction | None:
        return self._load(
            scratchpad_claim_transaction_manifest_path(
                self.data_root,
                workspace_id,
                draft_id,
                claim_id,
            ),
            ScratchClaimTransaction,
        )

    def list_all_claim_transactions(self) -> list[ScratchClaimTransaction]:
        """Discover pending claim journals for startup recovery."""

        transactions: list[ScratchClaimTransaction] = []
        root = self.data_root / "workspaces"
        for path in sorted(root.glob("*/scratchpad/drafts/*/transactions/claim_*.json")):
            transaction = self._load(path, ScratchClaimTransaction)
            if transaction is None:
                continue
            expected_path = scratchpad_claim_transaction_manifest_path(
                self.data_root,
                transaction.workspace_id,
                transaction.draft_id,
                transaction.claim.claim_id,
            )
            if path != expected_path:
                raise ScratchpadManifestError(
                    f"Scratchpad claim transaction path does not match payload: {path}"
                )
            transactions.append(transaction)
        return transactions

    def save_claim_transaction(self, transaction: ScratchClaimTransaction) -> None:
        path = scratchpad_claim_transaction_manifest_path(
            self.data_root,
            transaction.workspace_id,
            transaction.draft_id,
            transaction.claim.claim_id,
        )
        self._atomic_write(
            path,
            transaction.model_dump_json(indent=2, exclude_none=True),
        )

    def discard_claim_transaction(
        self,
        workspace_id: str,
        draft_id: str,
        claim_id: str,
    ) -> None:
        scratchpad_claim_transaction_manifest_path(
            self.data_root,
            workspace_id,
            draft_id,
            claim_id,
        ).unlink(missing_ok=True)

    def load_chat(
        self,
        workspace_id: str,
        chat_id: str,
    ) -> ChatScratchpadManifest | None:
        path = chat_scratchpad_manifest_path(self.data_root, workspace_id, chat_id)
        return self._load(path, ChatScratchpadManifest)

    def save_chat(self, manifest: ChatScratchpadManifest) -> None:
        path = chat_scratchpad_manifest_path(
            self.data_root,
            manifest.workspace_id,
            manifest.chat_id,
        )
        self._atomic_write(path, manifest.model_dump_json(indent=2, exclude_none=True))

    @staticmethod
    def _load(path: Path, model_type: type[ModelT]) -> ModelT | None:
        try:
            require_regular_storage_file(path)
            payload = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return None
        except OSError as exc:
            raise ScratchpadManifestError(f"Could not read Scratchpad manifest: {path}") from exc
        try:
            return model_type.model_validate_json(payload)
        except (ValidationError, ValueError) as exc:
            raise ScratchpadManifestError(f"Invalid Scratchpad manifest: {path}") from exc

    @staticmethod
    def _atomic_write(path: Path, payload: str) -> None:
        ensure_storage_directory(path.parent)
        temp_path = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
        try:
            with temp_path.open("x", encoding="utf-8") as file:
                file.write(payload)
                file.write("\n")
                file.flush()
                os.fsync(file.fileno())
            atomic_replace(temp_path, path)
        except BaseException:
            # This is an uncommitted atomic-write artifact, never a staged or
            # claimed Scratchpad item. It is safe to discard on write failure.
            temp_path.unlink(missing_ok=True)
            raise
