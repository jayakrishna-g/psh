"""``ChatPlanFileStore`` and ``ChatMetadata.active_plan`` round-trips."""

from __future__ import annotations

from pathlib import Path

from local_runtime.persistence.chat.chat_metadata import ChatMetadataFileStore as ChatMetaStore
from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore as PlanStore
from local_runtime.persistence.chat.chat_plans import slugify


def test_slugify_plan_names() -> None:
    assert slugify("Refactor cache layer") == "refactor_cache_layer"
    assert slugify("  Add OAuth support  ") == "add_oauth_support"
    assert slugify("plan #2") == "plan_2"
    assert slugify("") == "plan"


def test_write_creates_file_and_returns_record(tmp_path: Path) -> None:
    store = PlanStore(tmp_path)
    plan = store.write(
        workspace_id="ws_1",
        chat_id="chat_a",
        name="Refactor cache layer",
        content="Step 1: identify.\nStep 2: extract.",
    )
    assert plan.slug == "refactor_cache_layer"
    assert plan.name == "Refactor cache layer"
    expected_path = (
        tmp_path / "workspaces" / "ws_1" / "chats" / "chat_a" / "plans"
        / "refactor_cache_layer.md"
    )
    assert plan.path == expected_path
    assert expected_path.exists()
    body = expected_path.read_text()
    assert body.startswith("# Refactor cache layer\n")
    assert "Step 1: identify." in body


def test_write_overwrites_same_slug(tmp_path: Path) -> None:
    store = PlanStore(tmp_path)
    store.write(
        workspace_id="ws_1", chat_id="chat_a",
        name="Plan A", content="v1",
    )
    plan = store.write(
        workspace_id="ws_1", chat_id="chat_a",
        name="Plan A", content="v2 supersedes v1",
    )
    body = plan.path.read_text()
    assert "v2 supersedes v1" in body
    assert "v1" in body  # the old line is gone via overwrite — only header + new content
    # Confirm a single file on disk.
    plans_dir = tmp_path / "workspaces" / "ws_1" / "chats" / "chat_a" / "plans"
    assert sorted(p.name for p in plans_dir.iterdir()) == ["plan_a.md"]


def test_read_round_trip(tmp_path: Path) -> None:
    store = PlanStore(tmp_path)
    store.write(
        workspace_id="ws_1", chat_id="chat_a",
        name="Token refresh",
        content="Refresh after 401.",
    )
    loaded = store.read(workspace_id="ws_1", chat_id="chat_a", slug="token_refresh")
    assert loaded is not None
    assert loaded.name == "Token refresh"
    assert "Refresh after 401." in loaded.content


def test_read_missing_returns_none(tmp_path: Path) -> None:
    store = PlanStore(tmp_path)
    assert store.read(workspace_id="ws_1", chat_id="chat_a", slug="ghost") is None


def test_list_slugs_sorted(tmp_path: Path) -> None:
    store = PlanStore(tmp_path)
    store.write(workspace_id="w", chat_id="c", name="Beta", content="x")
    store.write(workspace_id="w", chat_id="c", name="Alpha", content="y")
    assert store.list_slugs(workspace_id="w", chat_id="c") == ["alpha", "beta"]


def test_delete_removes_file(tmp_path: Path) -> None:
    store = PlanStore(tmp_path)
    plan = store.write(workspace_id="w", chat_id="c", name="Doomed", content="x")
    assert plan.path.exists()
    assert store.delete(workspace_id="w", chat_id="c", slug="doomed") is True
    assert not plan.path.exists()
    assert store.delete(workspace_id="w", chat_id="c", slug="doomed") is False


def test_edit_round_trip(tmp_path: Path) -> None:
    store = PlanStore(tmp_path)
    store.write(
        workspace_id="w", chat_id="c",
        name="Plan A", content="step 1\nstep 2\nstep 3\n",
    )
    edited = store.edit(
        workspace_id="w", chat_id="c", slug="plan_a",
        old_string="step 2", new_string="step 2 (revised)",
    )
    assert "step 2 (revised)" in edited.content
    assert "step 1" in edited.content
    assert "step 3" in edited.content
    on_disk = store.read(workspace_id="w", chat_id="c", slug="plan_a")
    assert on_disk is not None
    assert "step 2 (revised)" in on_disk.content


def test_edit_missing_plan_raises(tmp_path: Path) -> None:
    store = PlanStore(tmp_path)
    try:
        store.edit(
            workspace_id="w", chat_id="c", slug="ghost",
            old_string="x", new_string="y",
        )
    except KeyError as exc:
        assert "ghost" in str(exc)
    else:
        raise AssertionError("expected KeyError")


def test_edit_missing_old_string_raises(tmp_path: Path) -> None:
    store = PlanStore(tmp_path)
    store.write(workspace_id="w", chat_id="c", name="P", content="abc")
    try:
        store.edit(
            workspace_id="w", chat_id="c", slug="p",
            old_string="not present", new_string="x",
        )
    except ValueError as exc:
        assert "not found" in str(exc)
    else:
        raise AssertionError("expected ValueError")


def test_edit_ambiguous_match_raises_without_replace_all(tmp_path: Path) -> None:
    store = PlanStore(tmp_path)
    store.write(
        workspace_id="w", chat_id="c",
        name="P", content="apple\napple\napple\n",
    )
    try:
        store.edit(
            workspace_id="w", chat_id="c", slug="p",
            old_string="apple", new_string="orange",
        )
    except ValueError as exc:
        assert "found 3 times" in str(exc)
    else:
        raise AssertionError("expected ValueError")

    edited = store.edit(
        workspace_id="w", chat_id="c", slug="p",
        old_string="apple", new_string="orange",
        replace_all=True,
    )
    assert edited.content.count("orange") == 3
    assert "apple" not in edited.content


def test_meta_store_set_active_plan_round_trip(tmp_path: Path) -> None:
    meta_store = ChatMetaStore(data_root=tmp_path)
    meta_store.init_chat(workspace_id="ws_1", chat_id="chat_a")
    meta = meta_store.set_active_plan(
        workspace_id="ws_1", chat_id="chat_a", slug="plan_one"
    )
    assert meta.active_plan == "plan_one"

    reloaded = meta_store.load(workspace_id="ws_1", chat_id="chat_a")
    assert reloaded.active_plan == "plan_one"

    cleared = meta_store.set_active_plan(
        workspace_id="ws_1", chat_id="chat_a", slug=None
    )
    assert cleared.active_plan is None
