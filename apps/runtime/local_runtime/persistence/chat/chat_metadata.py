"""Per-chat conversation metadata, persisted as JSON next to the JSONL segments.

The chat row in SQLite intentionally doesn't carry rolling per-turn telemetry.
That data lives next to the message bodies on disk:

    <data-root>/workspaces/<workspace_id>/chats/<chat_id>/meta.json

Schema (all fields optional except chat_id / workspace_id):

    {
        "chat_id": "...",
        "workspace_id": "...",
        "created_at": "ISO",
        "updated_at": "ISO",
        "cumulative_usage": {"input_tokens": int, "output_tokens": int,
                             "total_tokens": int, "cache_read_tokens": int,
                             "cache_write_tokens": int},
        "context_tokens_estimate": int,  # legacy; active context now lives on chat_segment.context_info
        "last_compaction_at": "ISO" | null,
        "segment_count": int,
        "turn_count": int,
        "model_history": [{"llm_id": "...", "harness_mode": "...",
                           "since_ts": "..."}],
        "last_finish_reason": "..." | null
    }

Writes are atomic: temp file + replace. Reads tolerate missing or partial
files (returning a fresh default), so a crash mid-write doesn't break a chat.
"""

from __future__ import annotations

import json
import tempfile
import uuid
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path

from local_runtime.persistence.files.atomic import atomic_replace
from local_runtime.persistence.files.file_layout import chat_dir, chat_meta_path


def _utcnow_iso() -> str:
    return datetime.now(UTC).isoformat()


def rekey_meta_file(folder: Path, *, workspace_id: str, chat_id: str) -> None:
    """Point a chat folder's ``meta.json`` at the workspace and chat it is filed
    under now, keeping every other field. A folder without one is left alone;
    one that cannot be read raises ``ValueError``."""
    path = folder / "meta.json"
    if not path.is_file():
        return
    try:
        meta = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"Unreadable chat metadata: {path}") from exc
    if not isinstance(meta, dict):
        raise ValueError(f"Unreadable chat metadata: {path}")
    if meta.get("workspace_id") == workspace_id and meta.get("chat_id") == chat_id:
        return
    meta["workspace_id"] = workspace_id
    meta["chat_id"] = chat_id
    temporary = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    temporary.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    atomic_replace(temporary, path)


@dataclass
class ChatUsage:
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0


@dataclass
class ModelHistoryEntry:
    llm_id: str | None = None
    harness_mode: str | None = None
    since_ts: str = field(default_factory=_utcnow_iso)


@dataclass
class ChatMetadata:
    chat_id: str
    workspace_id: str
    created_at: str = field(default_factory=_utcnow_iso)
    updated_at: str = field(default_factory=_utcnow_iso)
    cumulative_usage: ChatUsage = field(default_factory=ChatUsage)
    context_tokens_estimate: int = 0
    last_compaction_at: str | None = None
    segment_count: int = 1
    turn_count: int = 0
    model_history: list[ModelHistoryEntry] = field(default_factory=list)
    last_finish_reason: str | None = None
    active_plan: str | None = None
    """Slug of the plan whose **content is injected into the agent's
    system prompt** for the current chat — i.e. the plan the agent is
    working against. Set on every ``write_plan`` / ``edit_plan`` call;
    stays set *after* the user accepts the plan so the implementation
    turn has the plan in context. Cleared only when explicitly reset."""

    pending_plan_slug: str | None = None
    # A plan the user accepted for an external agent: its next turn is sent the
    # plan in full. Cairnly's own harness reads ``active_plan`` every turn instead.
    accepted_plan_slug: str | None = None
    """Slug of a plan **awaiting the user's Accept / Request-changes
    decision** in the UI. Distinct from ``active_plan`` (which tracks
    system-prompt context). Set by ``write_plan``/``edit_plan`` along
    with ``active_plan``; cleared by the ``accept_plan`` API endpoint.
    Drives the renderer's "Plan ready" bottom-sheet pill so the state
    survives chat reload."""


class ChatMetadataFileStore:
    """Atomic reader/writer for a chat's ``meta.json``."""

    def __init__(self, data_root: Path) -> None:
        self._data_root = data_root

    @property
    def data_root(self) -> Path:
        return self._data_root

    def load(self, *, workspace_id: str, chat_id: str) -> ChatMetadata:
        path = chat_meta_path(self._data_root, workspace_id, chat_id)
        if not path.exists():
            return ChatMetadata(chat_id=chat_id, workspace_id=workspace_id)
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return ChatMetadata(chat_id=chat_id, workspace_id=workspace_id)
        return _from_dict(raw, chat_id=chat_id, workspace_id=workspace_id)

    def save(self, meta: ChatMetadata) -> None:
        target = chat_meta_path(self._data_root, meta.workspace_id, meta.chat_id)
        target.parent.mkdir(parents=True, exist_ok=True)
        meta.updated_at = _utcnow_iso()
        payload = asdict(meta)
        # Atomic replace via tmpfile in the same directory.
        with tempfile.NamedTemporaryFile(
            mode="w",
            dir=target.parent,
            delete=False,
            encoding="utf-8",
            suffix=".tmp",
        ) as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=2)
            tmp_name = fh.name
        atomic_replace(tmp_name, target)

    def init_chat(self, *, workspace_id: str, chat_id: str) -> ChatMetadata:
        target = chat_dir(self._data_root, workspace_id, chat_id)
        target.mkdir(parents=True, exist_ok=True)
        meta = ChatMetadata(chat_id=chat_id, workspace_id=workspace_id)
        self.save(meta)
        return meta

    def record_turn(
        self,
        *,
        workspace_id: str,
        chat_id: str,
        llm_id: str | None,
        harness_mode: str | None,
        usage: dict[str, int] | None,
        finish_reason: str | None,
    ) -> ChatMetadata:
        """Update a chat's cumulative counters after a turn completes."""
        meta = self.load(workspace_id=workspace_id, chat_id=chat_id)
        meta.turn_count += 1
        if usage:
            meta.cumulative_usage.input_tokens += int(usage.get("input_tokens") or 0)
            meta.cumulative_usage.output_tokens += int(usage.get("output_tokens") or 0)
            meta.cumulative_usage.total_tokens += int(usage.get("total_tokens") or 0)
            meta.cumulative_usage.cache_read_tokens += int(usage.get("cache_read_tokens") or 0)
            meta.cumulative_usage.cache_write_tokens += int(usage.get("cache_write_tokens") or 0)
        if finish_reason is not None:
            meta.last_finish_reason = finish_reason
        last_model = meta.model_history[-1] if meta.model_history else None
        if (
            last_model is None
            or last_model.llm_id != llm_id
            or last_model.harness_mode != harness_mode
        ):
            meta.model_history.append(
                ModelHistoryEntry(llm_id=llm_id, harness_mode=harness_mode)
            )
        self.save(meta)
        return meta

    def record_compaction(self, *, workspace_id: str, chat_id: str) -> ChatMetadata:
        meta = self.load(workspace_id=workspace_id, chat_id=chat_id)
        meta.last_compaction_at = _utcnow_iso()
        meta.segment_count += 1
        self.save(meta)
        return meta

    def set_active_plan(
        self, *, workspace_id: str, chat_id: str, slug: str | None
    ) -> ChatMetadata:
        """Mark a plan slug as active (or clear it with ``slug=None``)."""
        meta = self.load(workspace_id=workspace_id, chat_id=chat_id)
        meta.active_plan = slug
        self.save(meta)
        return meta

    def set_pending_plan(
        self, *, workspace_id: str, chat_id: str, slug: str | None
    ) -> ChatMetadata:
        """Mark a plan slug as awaiting user review (or clear it with
        ``slug=None`` on Accept). Mirror of :meth:`set_active_plan`."""
        meta = self.load(workspace_id=workspace_id, chat_id=chat_id)
        meta.pending_plan_slug = slug
        self.save(meta)
        return meta

    def set_accepted_plan(
        self, *, workspace_id: str, chat_id: str, slug: str | None
    ) -> ChatMetadata:
        """The plan an external agent's next turn carries out (``None`` once it has)."""
        meta = self.load(workspace_id=workspace_id, chat_id=chat_id)
        meta.accepted_plan_slug = slug
        self.save(meta)
        return meta


def _from_dict(raw: dict, *, chat_id: str, workspace_id: str) -> ChatMetadata:
    usage_raw = raw.get("cumulative_usage") or {}
    usage = ChatUsage(
        input_tokens=int(usage_raw.get("input_tokens") or 0),
        output_tokens=int(usage_raw.get("output_tokens") or 0),
        total_tokens=int(usage_raw.get("total_tokens") or 0),
        cache_read_tokens=int(usage_raw.get("cache_read_tokens") or 0),
        cache_write_tokens=int(usage_raw.get("cache_write_tokens") or 0),
    )
    history_raw = raw.get("model_history") or []
    history = [
        ModelHistoryEntry(
            llm_id=item.get("llm_id"),
            harness_mode=item.get("harness_mode"),
            since_ts=item.get("since_ts") or _utcnow_iso(),
        )
        for item in history_raw
        if isinstance(item, dict)
    ]
    return ChatMetadata(
        chat_id=raw.get("chat_id") or chat_id,
        workspace_id=raw.get("workspace_id") or workspace_id,
        created_at=raw.get("created_at") or _utcnow_iso(),
        updated_at=raw.get("updated_at") or _utcnow_iso(),
        cumulative_usage=usage,
        context_tokens_estimate=int(raw.get("context_tokens_estimate") or 0),
        last_compaction_at=raw.get("last_compaction_at"),
        segment_count=int(raw.get("segment_count") or 1),
        turn_count=int(raw.get("turn_count") or 0),
        model_history=history,
        last_finish_reason=raw.get("last_finish_reason"),
        active_plan=raw.get("active_plan"),
        pending_plan_slug=raw.get("pending_plan_slug"),
        accepted_plan_slug=raw.get("accepted_plan_slug"),
    )


ChatMeta = ChatMetadata
ChatMetaStore = ChatMetadataFileStore

__all__ = [
    "ChatMeta",
    "ChatMetaStore",
    "ChatMetadata",
    "ChatMetadataFileStore",
    "ChatUsage",
    "ModelHistoryEntry",
]
