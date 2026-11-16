"""Pure path helpers for durable Scratchpad storage.

These helpers intentionally do not create directories. ``ScratchpadService``
performs creation only after validating workspace, draft, Chat, and reference
identifiers.
"""

from __future__ import annotations

from pathlib import Path

from local_runtime.persistence.files.file_layout import chat_dir, workspace_dir
from local_runtime.scratchpad.storage import storage_path


def workspace_scratchpad_dir(data_root: Path, workspace_id: str) -> Path:
    return workspace_dir(storage_path(data_root), workspace_id) / "scratchpad"


def workspace_scratchpad_lock_path(data_root: Path, workspace_id: str) -> Path:
    return workspace_scratchpad_dir(data_root, workspace_id) / ".lock"


def scratchpad_drafts_dir(data_root: Path, workspace_id: str) -> Path:
    return workspace_scratchpad_dir(data_root, workspace_id) / "drafts"


def scratchpad_draft_dir(data_root: Path, workspace_id: str, draft_id: str) -> Path:
    return scratchpad_drafts_dir(data_root, workspace_id) / draft_id


def scratchpad_draft_manifest_path(
    data_root: Path,
    workspace_id: str,
    draft_id: str,
) -> Path:
    return scratchpad_draft_dir(data_root, workspace_id, draft_id) / "manifest.json"


def scratchpad_draft_items_dir(
    data_root: Path,
    workspace_id: str,
    draft_id: str,
) -> Path:
    return scratchpad_draft_dir(data_root, workspace_id, draft_id) / "items"


def scratchpad_draft_item_path(
    data_root: Path,
    workspace_id: str,
    draft_id: str,
    ref_id: str,
) -> Path:
    return scratchpad_draft_items_dir(data_root, workspace_id, draft_id) / f"{ref_id}.blob"


def scratchpad_draft_transactions_dir(
    data_root: Path,
    workspace_id: str,
    draft_id: str,
) -> Path:
    return scratchpad_draft_dir(data_root, workspace_id, draft_id) / "transactions"


def scratchpad_draft_upload_lock_path(
    data_root: Path,
    workspace_id: str,
    draft_id: str,
) -> Path:
    """Serialize local upload admission and streaming for one durable draft."""

    return scratchpad_draft_transactions_dir(data_root, workspace_id, draft_id) / ".upload.lock"


def scratchpad_transaction_path(
    data_root: Path,
    workspace_id: str,
    draft_id: str,
    ref_id: str,
) -> Path:
    return (
        scratchpad_draft_transactions_dir(
            data_root,
            workspace_id,
            draft_id,
        )
        / f"{ref_id}.part"
    )


def scratchpad_transaction_manifest_path(
    data_root: Path,
    workspace_id: str,
    draft_id: str,
    ref_id: str,
) -> Path:
    return (
        scratchpad_draft_transactions_dir(
            data_root,
            workspace_id,
            draft_id,
        )
        / f"{ref_id}.json"
    )


def scratchpad_claim_transaction_manifest_path(
    data_root: Path,
    workspace_id: str,
    draft_id: str,
    claim_id: str,
) -> Path:
    return (
        scratchpad_draft_transactions_dir(
            data_root,
            workspace_id,
            draft_id,
        )
        / f"{claim_id}.json"
    )


def chat_scratchpad_dir(data_root: Path, workspace_id: str, chat_id: str) -> Path:
    return chat_dir(storage_path(data_root), workspace_id, chat_id) / "scratchpad"


def chat_scratchpad_manifest_path(
    data_root: Path,
    workspace_id: str,
    chat_id: str,
) -> Path:
    return chat_scratchpad_dir(data_root, workspace_id, chat_id) / "manifest.json"


def chat_scratchpad_objects_dir(
    data_root: Path,
    workspace_id: str,
    chat_id: str,
) -> Path:
    return chat_scratchpad_dir(data_root, workspace_id, chat_id) / "objects"


def chat_scratchpad_object_path(
    data_root: Path,
    workspace_id: str,
    chat_id: str,
    sha256: str,
) -> Path:
    return chat_scratchpad_objects_dir(data_root, workspace_id, chat_id) / f"{sha256}.blob"


def chat_scratchpad_agent_dir(
    data_root: Path,
    workspace_id: str,
    chat_id: str,
) -> Path:
    return chat_scratchpad_dir(data_root, workspace_id, chat_id) / "agent"


def chat_scratchpad_inputs_dir(
    data_root: Path,
    workspace_id: str,
    chat_id: str,
) -> Path:
    return chat_scratchpad_agent_dir(data_root, workspace_id, chat_id) / "inputs"


def chat_scratchpad_work_dir(
    data_root: Path,
    workspace_id: str,
    chat_id: str,
) -> Path:
    return chat_scratchpad_dir(data_root, workspace_id, chat_id) / "work"
