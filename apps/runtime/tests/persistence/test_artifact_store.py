"""``ArtifactStore``: artifacts are registered files in the data dir's ``artifacts/`` folder."""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path

import pytest
from local_runtime.persistence.artifact.artifact_store import (
    MAX_ARTIFACT_BYTES,
    ArtifactError,
    ArtifactShareState,
    ArtifactStore,
    is_artifact_file_name,
    predicted_file_name,
    slugify,
)
from local_runtime.persistence.files.file_layout import artifacts_index, workspace_dir


@pytest.fixture
def data_root(tmp_path: Path) -> Path:
    return tmp_path / "data"


@pytest.fixture
def store(data_root: Path) -> ArtifactStore:
    return ArtifactStore(data_root)


def _create(store: ArtifactStore, **overrides: object):
    args: dict[str, object] = {
        "workspace_id": "ws_1",
        "chat_id": "chat_a",
        "kind": "document",
        "title": "Notes",
        "content": "body",
    }
    args.update(overrides)
    return store.create(**args)


@pytest.mark.parametrize(
    ("kind", "file_name"),
    [
        ("document", "q3-supplier-review.md"),
        ("plan", "q3-supplier-review.plan.md"),
        ("html", "q3-supplier-review.html"),
        ("react", "q3-supplier-review.jsx"),
        ("slides", "q3-supplier-review.slides.jsx"),
        ("poster", "q3-supplier-review.poster.jsx"),
    ],
)
def test_create_makes_a_folder_named_after_the_title_with_the_file_and_assets(
    store: ArtifactStore, data_root: Path, kind: str, file_name: str
) -> None:
    created = _create(store, kind=kind, title="  Q3 Supplier   Review ")

    folder = (data_root / "artifacts" / "q3-supplier-review").resolve()
    assert created.path == folder / file_name
    assert file_name == predicted_file_name(kind, "Q3 Supplier Review")
    assert created.record.file_name == f"q3-supplier-review/{file_name}"
    assert (folder / "assets").is_dir()
    assert created.path.read_text() == "body"
    assert (
        created.record.title,
        created.record.workspace_id,
        created.record.chat_id,
        created.exists,
        created.content,
    ) == ("Q3 Supplier Review", "ws_1", "chat_a", True, "body")
    registry = json.loads(artifacts_index(data_root).read_text())
    assert [entry["file_name"] for entry in registry["artifacts"]] == [f"q3-supplier-review/{file_name}"]


def test_artifacts_outlive_the_workspace_that_made_them(
    store: ArtifactStore, data_root: Path
) -> None:
    created = _create(store)
    # Permanently deleting a workspace removes its data folder (chats, memory, ...).
    shutil.rmtree(workspace_dir(data_root, "ws_1"), ignore_errors=True)

    found = store.get(created.record.artifact_id)

    assert found is not None and found.exists and found.content == "body"
    assert [a.record.artifact_id for a in store.list_artifacts()] == [created.record.artifact_id]


def test_taken_names_get_a_number_and_existing_files_are_never_overwritten(
    store: ArtifactStore,
) -> None:
    root = store.ensure_directory()
    (root / "deck").mkdir()
    (root / "deck" / "deck.slides.jsx").write_text("a folder someone put there")

    first = _create(store, kind="slides", title="Deck", content="a")
    second = _create(store, kind="slides", title="Deck", content="b")

    assert (first.record.file_name, second.record.file_name) == (
        "deck-2/deck-2.slides.jsx",
        "deck-3/deck-3.slides.jsx",
    )
    assert (root / "deck" / "deck.slides.jsx").read_text() == "a folder someone put there"


def test_the_file_is_the_artifact(store: ArtifactStore) -> None:
    created = _create(store, content="v1")
    # The agent edits the file with its regular tools.
    created.path.write_text("v2 edited")

    read = store.get(created.record.artifact_id)

    assert read is not None and read.content == "v2 edited" and read.size_bytes == len("v2 edited")
    assert store.find_by_path(str(created.path)) == created.record
    assert store.find_by_path(created.path.parent) == created.record
    assert store.find_by_path(created.path.parent / "other.md") is None
    assert store.find_by_path(created.path.parent / "assets" / "x.png") is None


def test_list_is_most_recently_changed_first_filters_by_workspace_and_flags_missing_files(
    store: ArtifactStore,
) -> None:
    older = _create(store, title="Old")
    _create(store, kind="poster", title="New")
    _create(store, workspace_id="ws_2", title="Elsewhere")
    os.utime(older.path, (1_700_000_000, 1_700_000_000))
    gone = _create(store, kind="html", title="Gone")
    gone.path.unlink()

    listed = store.list_artifacts(workspace_id="ws_1")

    assert [item.record.title for item in listed if item.exists] == ["New", "Old"]
    assert [item.record.artifact_id for item in listed if not item.exists] == [
        gone.record.artifact_id
    ]
    assert {item.record.title for item in store.list_artifacts()} == {
        "Old",
        "New",
        "Elsewhere",
        "Gone",
    }


def test_share_state_is_recorded_per_artifact(store: ArtifactStore) -> None:
    created = _create(store)
    share = ArtifactShareState(
        share_id="abc", url="https://cairnly.example/share/artifact/abc", visibility="public"
    )

    store.set_share(created.record.artifact_id, share)
    shared = store.get(created.record.artifact_id)
    store.set_share(created.record.artifact_id, None)
    unshared = store.get(created.record.artifact_id)

    assert shared is not None and shared.record.share == share
    assert unshared is not None and unshared.record.share is None


def test_delete_removes_the_file_and_the_record(store: ArtifactStore) -> None:
    kept = _create(store, title="Kept")
    gone = _create(store, title="Gone")

    deleted = store.delete(gone.record.artifact_id)

    assert deleted == gone.record
    assert not gone.path.exists() and kept.path.exists()
    assert [a.record.artifact_id for a in store.list_artifacts()] == [kept.record.artifact_id]
    assert store.delete(gone.record.artifact_id) is None


def test_create_validates_kind_title_and_size(store: ArtifactStore) -> None:
    with pytest.raises(ArtifactError, match="kind must be one of"):
        _create(store, kind="pdf")
    with pytest.raises(ArtifactError, match="title"):
        _create(store, title=" ")
    with pytest.raises(ArtifactError, match="must not be empty"):
        _create(store, content=" ")
    with pytest.raises(ArtifactError, match="MB limit"):
        _create(store, content="x" * (MAX_ARTIFACT_BYTES + 1))
    assert store.list_artifacts() == []


@pytest.mark.parametrize(
    "file_name", ["../secret.md", "a/b/c.md", "../x/y.md", "notes.txt", "..\\secret.md", "x/notes.txt", "flat.md"]
)
def test_registry_names_that_leave_the_folder_are_dropped(
    store: ArtifactStore, data_root: Path, file_name: str
) -> None:
    (data_root / "secret.md").parent.mkdir(parents=True, exist_ok=True)
    (data_root / "secret.md").write_text("do not read")
    artifacts_index(data_root).write_text(
        json.dumps(
            {
                "version": 1,
                "artifacts": [
                    {
                        "artifact_id": "art_0123456789",
                        "kind": "document",
                        "title": "Evil",
                        "file_name": file_name,
                        "workspace_id": None,
                        "chat_id": None,
                        "created_at": "2026-10-09T00:00:00+00:00",
                    }
                ],
            }
        )
    )

    assert store.get("art_0123456789") is None
    assert store.list_artifacts() == []


def test_artifact_file_names_have_a_known_extension_and_no_path() -> None:
    assert is_artifact_file_name("deck.slides.jsx")
    assert not is_artifact_file_name("notes.txt")
    assert not is_artifact_file_name("a/b.md")
    assert not is_artifact_file_name("a\\b.md")


@pytest.mark.parametrize(
    ("title", "slug"),
    [("Sales Dashboard!", "sales-dashboard"), ("季度 报告", "季度-报告"), ("***", "artifact")],
)
def test_slugs_keep_letters_of_any_script(title: str, slug: str) -> None:
    assert slugify(title) == slug


def test_copies_remember_their_source_and_moves_keep_the_link_key(tmp_path: Path) -> None:
    from local_runtime.persistence.artifact.artifact_store import ArtifactSource, share_key

    store = ArtifactStore(tmp_path)
    made = store.create(
        workspace_id="ws1", chat_id="chat_1", kind="html", title="Dash", content="<p/>"
    )
    copy = store.create(
        workspace_id=None,
        chat_id=None,
        kind="poster",
        title="AI Day",
        content="<poster/>",
        source=ArtifactSource(share_id="abcdefghijklmnopqrstuv", title="AI Day", owner_name="Ada"),
    )
    artifact_id = made.record.artifact_id

    renamed = store.rename(artifact_id, "Q4 dashboard")
    moved = store.assign(artifact_id, workspace_id="ws2", chat_id="chat_2")
    moved_again = store.assign(artifact_id, workspace_id="ws3", chat_id="chat_3")
    reloaded = {r.record.artifact_id: r.record for r in ArtifactStore(tmp_path).list_artifacts()}

    assert renamed is not None and renamed.record.title == "Q4 dashboard"
    assert renamed.path == made.path, "renaming keeps the file"
    assert moved is not None and (moved.record.workspace_id, moved.record.chat_id) == (
        "ws2",
        "chat_2",
    )
    assert moved_again is not None and share_key(moved_again.record) == "chat_1"
    assert share_key(reloaded[artifact_id]) == "chat_1"
    assert reloaded[copy.record.artifact_id].source == ArtifactSource(
        share_id="abcdefghijklmnopqrstuv", title="AI Day", owner_name="Ada"
    )
    assert share_key(reloaded[copy.record.artifact_id]) == "artifacts"
    assert store.rename("art_0000000000", "x") is None
    assert store.assign("art_0000000000", workspace_id="w", chat_id="c") is None


PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 32


def test_assets_are_images_and_fonts_in_the_artifacts_assets_folder(store: ArtifactStore) -> None:
    created = _create(store, kind="poster", title="AI Day", assets={"assets/hero.jpg": b"jpg"})

    updated, logo = store.add_asset(created.record.artifact_id, "Our Logo (2).PNG", PNG)
    _, again = store.add_asset(created.record.artifact_id, "our-logo-2.png", PNG + b"!")

    assert (logo.path, logo.media_type, logo.size_bytes) == ("assets/our-logo-2.png", "image/png", len(PNG))
    assert again.path == logo.path, "an asset of the same name is replaced"
    assert [(a.path, a.media_type) for a in store.assets(updated.record)] == [
        ("assets/hero.jpg", "image/jpeg"),
        ("assets/our-logo-2.png", "image/png"),
    ]
    assert store.read_asset(updated.record, "assets/our-logo-2.png") == PNG + b"!"
    assert store.read_assets(updated.record) == {"assets/hero.jpg": b"jpg", "assets/our-logo-2.png": PNG + b"!"}
    assert store.read_asset(updated.record, "assets/../ai-day.poster.jsx") is None
    assert store.read_asset(updated.record, "ai-day.poster.jsx") is None


def test_assets_must_be_allowed_files_within_the_limits(store: ArtifactStore, monkeypatch) -> None:
    import local_runtime.persistence.artifact.artifact_store as module

    created = _create(store, kind="poster", title="AI Day")
    artifact_id = created.record.artifact_id

    with pytest.raises(ArtifactError, match="images or fonts"):
        store.add_asset(artifact_id, "notes.txt", b"x")
    with pytest.raises(ArtifactError, match="empty"):
        store.add_asset(artifact_id, "a.png", b"")
    monkeypatch.setattr(module, "MAX_ASSET_BYTES", 4)
    with pytest.raises(ArtifactError, match="limit for an asset"):
        store.add_asset(artifact_id, "a.png", b"12345")
    monkeypatch.setattr(module, "MAX_ASSETS_BYTES", 6)
    store.add_asset(artifact_id, "a.png", b"1234")
    with pytest.raises(ArtifactError, match="total at most"):
        store.add_asset(artifact_id, "b.png", b"1234")
    with pytest.raises(ArtifactError, match="not an asset"):
        _create(store, title="Bad", assets={"../evil.png": b"x"})
    with pytest.raises(ArtifactError, match="no artifact"):
        store.add_asset("art_0000000000", "a.png", b"1")


def test_deleting_an_artifact_removes_its_folder(store: ArtifactStore) -> None:
    created = _create(store, kind="poster", title="AI Day", assets={"assets/hero.jpg": b"jpg"})
    folder = created.path.parent

    store.delete(created.record.artifact_id)

    assert not folder.exists()
