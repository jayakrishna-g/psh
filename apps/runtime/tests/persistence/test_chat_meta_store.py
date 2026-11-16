"""ChatMetadataFileStore — atomic load/save of per-chat ``meta.json``."""

from __future__ import annotations

import json
from pathlib import Path

from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore


def test_init_chat_writes_default(tmp_path: Path) -> None:
    store = ChatMetaStore(data_root=tmp_path)
    meta = store.init_chat(workspace_id="ws_1", chat_id="chat_a")
    path = tmp_path / "workspaces" / "ws_1" / "chats" / "chat_a" / "meta.json"
    assert path.exists()
    body = json.loads(path.read_text())
    assert body["chat_id"] == "chat_a"
    assert body["workspace_id"] == "ws_1"
    assert body["turn_count"] == 0
    assert meta.cumulative_usage.total_tokens == 0


def test_legacy_usage_loads_with_zero_cache_counts_and_preserves_new_counts(tmp_path: Path) -> None:
    from local_runtime.schemas.chat import ChatUsageSummary

    store = ChatMetaStore(data_root=tmp_path)
    store.init_chat(workspace_id="ws_1", chat_id="chat_a")
    path = tmp_path / "workspaces/ws_1/chats/chat_a/meta.json"
    body = json.loads(path.read_text())
    body["cumulative_usage"] = {"input_tokens": 10, "output_tokens": 5, "total_tokens": 15}
    path.write_text(json.dumps(body))
    loaded = store.load(workspace_id="ws_1", chat_id="chat_a")
    assert getattr(loaded.cumulative_usage, "cache_read_tokens", None) == 0
    assert getattr(loaded.cumulative_usage, "cache_write_tokens", None) == 0
    store.record_turn(workspace_id="ws_1", chat_id="chat_a", llm_id="llm-1", harness_mode="edit",
                      usage={"input_tokens": 10, "output_tokens": 5, "total_tokens": 15,
                             "cache_read_tokens": 6, "cache_write_tokens": 2}, finish_reason="stop")
    summary = ChatUsageSummary.model_validate(json.loads(path.read_text())["cumulative_usage"])
    assert summary.model_dump() == {"input_tokens": 20, "output_tokens": 10, "total_tokens": 30,
                                    "cache_read_tokens": 6, "cache_write_tokens": 2}


def test_record_turn_accumulates_usage(tmp_path: Path) -> None:
    store = ChatMetaStore(data_root=tmp_path)
    store.init_chat(workspace_id="ws_1", chat_id="chat_a")

    store.record_turn(
        workspace_id="ws_1",
        chat_id="chat_a",
        llm_id="llm-1",
        harness_mode="edit",
        usage={"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
        finish_reason="stop",
    )
    store.record_turn(
        workspace_id="ws_1",
        chat_id="chat_a",
        llm_id="llm-1",
        harness_mode="edit",
        usage={"input_tokens": 7, "output_tokens": 3, "total_tokens": 10},
        finish_reason="stop",
    )
    meta = store.load(workspace_id="ws_1", chat_id="chat_a")
    assert meta.turn_count == 2
    assert meta.cumulative_usage.input_tokens == 17
    assert meta.cumulative_usage.output_tokens == 8
    assert meta.cumulative_usage.total_tokens == 25
    assert meta.last_finish_reason == "stop"
    # Same model both turns → one history entry.
    assert len(meta.model_history) == 1
    assert meta.model_history[0].llm_id == "llm-1"


def test_model_history_appends_on_change(tmp_path: Path) -> None:
    store = ChatMetaStore(data_root=tmp_path)
    store.init_chat(workspace_id="ws_1", chat_id="chat_a")
    store.record_turn(
        workspace_id="ws_1", chat_id="chat_a", llm_id="llm-1",
        harness_mode="edit", usage=None, finish_reason=None,
    )
    store.record_turn(
        workspace_id="ws_1", chat_id="chat_a", llm_id="llm-2",
        harness_mode="plan", usage=None, finish_reason=None,
    )
    meta = store.load(workspace_id="ws_1", chat_id="chat_a")
    assert [(e.llm_id, e.harness_mode) for e in meta.model_history] == [
        ("llm-1", "edit"),
        ("llm-2", "plan"),
    ]


def test_record_compaction_bumps_segment_count(tmp_path: Path) -> None:
    store = ChatMetaStore(data_root=tmp_path)
    store.init_chat(workspace_id="ws_1", chat_id="chat_a")
    meta = store.record_compaction(workspace_id="ws_1", chat_id="chat_a")
    assert meta.segment_count == 2
    assert meta.last_compaction_at is not None


def test_load_returns_default_when_missing(tmp_path: Path) -> None:
    store = ChatMetaStore(data_root=tmp_path)
    meta = store.load(workspace_id="ws_x", chat_id="chat_y")
    assert meta.chat_id == "chat_y"
    assert meta.workspace_id == "ws_x"
    assert meta.turn_count == 0


def test_save_is_atomic(tmp_path: Path) -> None:
    """A second save with different data fully replaces the previous file."""
    store = ChatMetaStore(data_root=tmp_path)
    meta = store.init_chat(workspace_id="ws_1", chat_id="chat_a")
    meta.turn_count = 5
    meta.cumulative_usage.total_tokens = 999
    store.save(meta)

    path = tmp_path / "workspaces" / "ws_1" / "chats" / "chat_a" / "meta.json"
    body = json.loads(path.read_text())
    assert body["turn_count"] == 5
    assert body["cumulative_usage"]["total_tokens"] == 999


def test_active_plan_defaults_to_none(tmp_path: Path) -> None:
    store = ChatMetaStore(data_root=tmp_path)
    meta = store.init_chat(workspace_id="ws_1", chat_id="chat_a")
    assert meta.active_plan is None


def test_active_plan_persisted_via_set_active_plan(tmp_path: Path) -> None:
    store = ChatMetaStore(data_root=tmp_path)
    store.init_chat(workspace_id="ws_1", chat_id="chat_a")
    store.set_active_plan(
        workspace_id="ws_1", chat_id="chat_a", slug="refactor_cache"
    )
    body = json.loads(
        (tmp_path / "workspaces" / "ws_1" / "chats" / "chat_a" / "meta.json").read_text()
    )
    assert body["active_plan"] == "refactor_cache"
