from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from local_runtime.deps import get_settings
from local_runtime.manager.service import ManagerService
from local_runtime.persistence.sql.engine import init_db
from local_runtime.profile.http_router import router
from local_runtime.profile.local import profile_path
from local_runtime.profile.owner import resolve_local_owner
from local_runtime.settings import RuntimeSettings

CLOUD = "7d4f7b52-64b5-4a2e-9d8b-2a3c4d5e6f70"
OTHER_CLOUD = "11111111-2222-4333-8444-555555555555"


@pytest.fixture
async def make_settings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("USER", "osuser")
    monkeypatch.delenv("CLI_USER_ID", raising=False)
    engine, _ = await init_db(tmp_path / "cairnly.db", dev_mode=True)
    await engine.dispose()

    def make(**overrides) -> RuntimeSettings:
        return RuntimeSettings(dev_mode=True, db_path=tmp_path / "cairnly.db", **overrides)

    return make


def _add_chats(settings: RuntimeSettings, *chats: tuple[str, str]) -> None:
    with closing(sqlite3.connect(settings.db_path)) as conn, conn:
        conn.executemany(
            "INSERT INTO chat (id, user_id, status, is_pinned, metadata, extra, created_at, updated_at) "
            "VALUES (?, ?, 'active', 0, '{}', '{}', '2026-01-01', '2026-01-01')",
            chats,
        )


def _owners(path: Path) -> dict[str, str]:
    with closing(sqlite3.connect(path)) as conn:
        return dict(conn.execute("SELECT id, user_id FROM chat").fetchall())


def test_a_new_install_gets_a_random_id_that_survives_an_os_rename(make_settings, monkeypatch) -> None:
    first = resolve_local_owner(make_settings())
    monkeypatch.setenv("USER", "renamed")
    second = make_settings()

    assert first != "osuser"
    assert resolve_local_owner(second) == first
    assert second.default_user_id == first


def test_the_profile_shows_the_settled_id_and_keeps_it_through_edits(make_settings, monkeypatch) -> None:
    monkeypatch.setenv("LOGNAME", "osuser")
    settings = make_settings()
    owner = resolve_local_owner(settings)
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_settings] = lambda: settings
    client = TestClient(app)

    before = client.get("/api/profile").json()
    client.patch("/api/profile", json={"display_name": "Ada"})

    assert (before["id"], before["display_name"]) == (owner, "osuser")
    assert resolve_local_owner(make_settings()) == owner


def test_signed_in_and_signed_out_chats_all_end_up_with_the_cloud_id(make_settings) -> None:
    settings = make_settings()
    _add_chats(settings, ("a", "osuser"), ("b", "osuser"), ("c", CLOUD), ("d", OTHER_CLOUD), ("e", CLOUD))

    assert resolve_local_owner(settings) == CLOUD

    assert set(_owners(settings.db_path).values()) == {CLOUD}
    backup = settings.db_path.with_name("cairnly.db.before-local-owner")
    assert _owners(backup) == {"a": "osuser", "b": "osuser", "c": CLOUD, "d": OTHER_CLOUD, "e": CLOUD}


def test_a_single_existing_owner_is_kept_without_touching_the_database(make_settings) -> None:
    settings = make_settings()
    _add_chats(settings, ("a", "osuser"))

    assert resolve_local_owner(settings) == "osuser"
    assert not settings.db_path.with_name("cairnly.db.before-local-owner").exists()


def test_space_assistant_chats_stay_where_their_derived_id_points(make_settings) -> None:
    settings = make_settings()
    kept, moved_away = ManagerService.chat_id(CLOUD), ManagerService.chat_id("osuser")
    _add_chats(settings, (kept, CLOUD), (moved_away, "osuser"), ("a", "osuser"))

    resolve_local_owner(settings)

    assert _owners(settings.db_path) == {kept: CLOUD, moved_away: "osuser", "a": CLOUD}


def test_daily_briefs_follow_their_owner_and_the_kept_one_wins_a_clash(make_settings) -> None:
    settings = make_settings()
    _add_chats(settings, ("a", "osuser"), ("b", CLOUD))
    with closing(sqlite3.connect(settings.db_path)) as conn, conn:
        conn.executemany(
            "INSERT INTO daily_brief_settings VALUES (?, ?, 'x', 'x')", [("osuser", '"old"'), (CLOUD, '"kept"')]
        )

    resolve_local_owner(settings)

    with closing(sqlite3.connect(settings.db_path)) as conn:
        assert conn.execute("SELECT config FROM daily_brief_settings WHERE user_id = ?", (CLOUD,)).fetchall() == [
            ('"kept"',)
        ]


def test_without_local_chats_the_signed_in_account_still_owns_its_remote_data(make_settings) -> None:
    assert resolve_local_owner(make_settings(), cloud_user_id=CLOUD) == CLOUD


def test_signing_in_later_never_changes_the_owner(make_settings) -> None:
    owner = resolve_local_owner(make_settings())

    assert resolve_local_owner(make_settings(), cloud_user_id=CLOUD) == owner


def test_a_damaged_profile_recovers_the_owner_from_the_chats(make_settings) -> None:
    settings = make_settings()
    owner = resolve_local_owner(settings)
    _add_chats(settings, ("a", owner))
    profile_path(settings).write_text("{not json")

    assert resolve_local_owner(make_settings()) == owner


def test_a_failed_move_is_undone_and_retried_on_the_next_start(make_settings) -> None:
    settings = make_settings()
    _add_chats(settings, ("a", "osuser"), ("b", CLOUD))
    with closing(sqlite3.connect(settings.db_path)) as conn, conn:
        conn.execute("ALTER TABLE daily_brief_artifact RENAME TO hidden")
    with pytest.raises(sqlite3.OperationalError):
        resolve_local_owner(settings)
    assert _owners(settings.db_path) == {"a": "osuser", "b": CLOUD}
    assert not profile_path(settings).exists()

    with closing(sqlite3.connect(settings.db_path)) as conn, conn:
        conn.execute("ALTER TABLE hidden RENAME TO daily_brief_artifact")
    assert resolve_local_owner(make_settings()) == CLOUD
    assert set(_owners(settings.db_path).values()) == {CLOUD}


def test_a_stored_display_name_is_kept_when_the_id_is_added(make_settings) -> None:
    settings = make_settings()
    path = profile_path(settings)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"display_name": "Ada"}))

    owner = resolve_local_owner(settings)

    assert json.loads(path.read_text()) == {"display_name": "Ada", "id": owner}


@pytest.mark.parametrize("overrides", [{"default_user_id": "chosen"}, {"scope_user_id": "chosen"}])
def test_an_id_the_caller_chose_is_left_alone(make_settings, overrides) -> None:
    settings = make_settings(**overrides)
    _add_chats(settings, ("a", "osuser"), ("b", CLOUD))

    assert resolve_local_owner(settings) == "chosen"
    assert _owners(settings.db_path) == {"a": "osuser", "b": CLOUD}


def test_starting_the_runtime_settles_the_owner_before_serving(make_settings) -> None:
    from local_runtime.main import create_runtime_app

    settings = make_settings()
    _add_chats(settings, ("a", "osuser"), ("b", CLOUD))

    with TestClient(create_runtime_app(settings, auth_token="transport")) as client:
        profile = client.get("/api/profile", headers={"Authorization": "Bearer transport"})

    assert profile.status_code == 200
    assert profile.json()["id"] == CLOUD
    assert set(_owners(settings.db_path).values()) == {CLOUD}
