"""Filesystem path helpers for workspace-scoped chat storage.

Layout (rooted at a runtime data directory):

    <data-root>/
    ├── memory/
    │   └── MEMORY.md
    ├── artifacts/           (artifact files; outlive the workspaces that made them)
    │   └── q3-review.slides.jsx
    ├── artifacts.json       (their registry)
    └── workspaces/
        └── <workspace-id>/
            ├── memory/
            │   └── MEMORY.md
            └── chats/
                └── <chat-id>/
                    ├── meta.json
                    ├── plans/
                    │   ├── feature_x.md
                    │   └── refactor_y.md
                    ├── segment-000.jsonl
                    └── segment-NNN.jsonl

These helpers do NOT create directories — callers do that explicitly at
chat-init time so we never touch the filesystem from a pure-path helper.
"""

from __future__ import annotations

from pathlib import Path


def workspace_dir(data_root: Path, workspace_id: str) -> Path:
    return data_root / "workspaces" / workspace_id


def global_memory_dir(data_root: Path) -> Path:
    """Personal memory shared by workspaces in this user-scoped runtime."""

    return data_root / "memory"


def workspace_memory_dir(data_root: Path, workspace_id: str) -> Path:
    return workspace_dir(data_root, workspace_id) / "memory"


def chat_dir(data_root: Path, workspace_id: str, chat_id: str) -> Path:
    return workspace_dir(data_root, workspace_id) / "chats" / chat_id


def chat_meta_path(data_root: Path, workspace_id: str, chat_id: str) -> Path:
    return chat_dir(data_root, workspace_id, chat_id) / "meta.json"


def chat_plans_dir(data_root: Path, workspace_id: str, chat_id: str) -> Path:
    return chat_dir(data_root, workspace_id, chat_id) / "plans"


def chat_pending_path(data_root: Path, workspace_id: str, chat_id: str) -> Path:
    """Sidecar holding a turn suspended at approval (see ``PendingApproval``)."""
    return chat_dir(data_root, workspace_id, chat_id) / "pending_interaction.json"


def chat_submission_ledger_path(data_root: Path, workspace_id: str, chat_id: str) -> Path:
    """Append-only idempotency records retained across active-history rewrites."""
    return chat_dir(data_root, workspace_id, chat_id) / "submission-ledger.jsonl"


def chat_plan_path(data_root: Path, workspace_id: str, chat_id: str, slug: str) -> Path:
    return chat_plans_dir(data_root, workspace_id, chat_id) / f"{slug}.md"


def artifacts_dir(data_root: Path) -> Path:
    """The user's artifact files (see ``persistence.artifact.artifact_store``)."""
    return data_root / "artifacts"


def artifacts_index(data_root: Path) -> Path:
    """The registry of the artifact files: ids, kinds, titles, provenance, shares."""
    return data_root / "artifacts.json"


def segment_filename(seq: int) -> str:
    return f"segment-{seq:03d}.jsonl"


def segment_path(data_root: Path, workspace_id: str, chat_id: str, seq: int) -> Path:
    return chat_dir(data_root, workspace_id, chat_id) / segment_filename(seq)
