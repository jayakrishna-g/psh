import asyncio
import json
import sqlite3
import subprocess
import sys

import pytest
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint, RecoveryStore


def checkpoint():
    return RecoveryCheckpoint(
        request_id="request-1",
        chat_id="chat-1",
        workspace_id="workspace-1",
        user_message_id="user-1",
        llm_id="model-1",
        history_revision="revision-1",
        payload={"messages": [], "ui": {}},
    )


@pytest.mark.asyncio
async def test_attempt_budget_and_waiting_state_survive_reopen(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    await store.update("chat-1", "request-1", attempts=3, state="waiting_for_connection")
    reopened = RecoveryStore(tmp_path)
    record = await reopened.get("chat-1")
    assert record.attempts == 3
    assert record.state == "waiting_for_connection"
    assert [item.request_id for item in await reopened.pending()] == ["request-1"]


@pytest.mark.asyncio
async def test_duplicate_recovery_claim_is_atomic(tmp_path):
    first, second = RecoveryStore(tmp_path), RecoveryStore(tmp_path)
    await first.create(checkpoint())
    claims = await asyncio.gather(
        first.claim("chat-1", "request-1", "runtime-1"),
        second.claim("chat-1", "request-1", "runtime-1"),
    )
    assert sum(item is not None for item in claims) == 1


@pytest.mark.asyncio
async def test_superseded_worker_cannot_update_new_request(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    newer = checkpoint().model_copy(update={"request_id": "request-2"})
    await store.create(newer)
    assert await store.update("chat-1", "request-1", state="completed") is None
    assert (await store.get("chat-1")).request_id == "request-2"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "request_id,previous,state,moves",
    [
        ("request-1", "revision-1", "switching_model", True),
        ("request-1", "revision-1", "waiting_for_connection", True),
        # Someone else changed the conversation first: the guard must still fire.
        ("request-1", "revision-other", "switching_model", False),
        ("request-2", "revision-1", "switching_model", False),
        ("request-1", "revision-1", "model_completed", False),
        ("request-1", "revision-1", "superseded", False),
    ],
)
async def test_rebase_follows_only_a_pending_checkpoint_still_at_the_previous_revision(
    tmp_path,
    request_id,
    previous,
    state,
    moves,
):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint().model_copy(update={"state": state}))
    rebased = await store.rebase_history("chat-1", request_id, previous=previous, current="revision-2")
    saved = await store.get("chat-1")
    assert (rebased is not None) is moves
    assert saved.history_revision == ("revision-2" if moves else "revision-1")
    assert saved.state == state


@pytest.mark.asyncio
async def test_interrupted_tool_boundary_is_not_automatically_recoverable(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    await store.update("chat-1", "request-1", state="model_completed")
    assert await RecoveryStore(tmp_path).pending() == []


@pytest.mark.asyncio
async def test_corrupt_checkpoint_is_never_executed(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    with sqlite3.connect(store.db_path) as db:
        db.execute("UPDATE recovery_payloads SET payload='{broken}'")
    with pytest.raises(ValueError):
        await store.get("chat-1")


@pytest.mark.asyncio
async def test_reservations_are_atomic_and_survive_process_reopen(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    await store.claim("chat-1", "request-1", "runtime-1")
    stores = [RecoveryStore(tmp_path) for _ in range(8)]
    results = await asyncio.gather(
        *[candidate.reserve_attempt("chat-1", "request-1", "runtime-1") for candidate in stores]
    )
    assert sorted(result.attempts for result in results if result is not None) == [1, 2, 3, 4, 5]
    assert (await RecoveryStore(tmp_path).get("chat-1")).attempts == 5


@pytest.mark.asyncio
async def test_cancelled_request_cannot_be_revived_by_old_worker(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    await store.claim("chat-1", "request-1", "runtime-1")
    await store.update("chat-1", "request-1", state="cancelled")
    assert await store.reserve_attempt("chat-1", "request-1", "runtime-1") is None
    assert await store.update("chat-1", "request-1", state="sending") is None
    assert (await store.get("chat-1")).state == "cancelled"


@pytest.mark.asyncio
async def test_startup_releases_prior_runtime_claim_without_resetting_budget(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    await store.claim("chat-1", "request-1", "old-runtime")
    await store.update("chat-1", "request-1", attempts=2)
    restarted = RecoveryStore(tmp_path)
    await restarted.reconcile_startup()
    pending = await restarted.pending()
    assert len(pending) == 1
    assert pending[0].attempts == 2
    assert pending[0].claimed_by is None
    assert await restarted.claim("chat-1", "request-1", "new-runtime") is not None


@pytest.mark.asyncio
async def test_corrupt_checkpoint_does_not_block_other_pending_chats(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    with sqlite3.connect(store.db_path) as db:
        db.execute("UPDATE recovery_payloads SET payload='{broken}'")
    healthy = checkpoint().model_copy(update={"chat_id": "chat-2", "request_id": "request-2"})
    await store.create(healthy)
    await store.reconcile_startup()
    assert [record.chat_id for record in await store.pending()] == ["chat-2"]
    with sqlite3.connect(store.db_path) as db:
        assert db.execute("SELECT payload FROM recovery_payloads WHERE chat_id='chat-1'").fetchone()[0] == "{broken}"


@pytest.mark.asyncio
async def test_cancellation_waits_for_atomic_publication_before_stop_can_retire_it(tmp_path, monkeypatch):
    import threading

    entered, release = threading.Event(), threading.Event()
    original = RecoveryStore._save

    def gated_write(db, current, updated):
        entered.set()
        if not release.wait(3):
            raise TimeoutError("Test did not release checkpoint publication")
        original(db, current, updated)

    monkeypatch.setattr(RecoveryStore, "_save", staticmethod(gated_write))
    store = RecoveryStore(tmp_path)
    task = asyncio.create_task(store.create(checkpoint()))
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        task.cancel()
        await asyncio.sleep(0.02)
        # Cancellation must not escape while a worker can still publish a
        # resumable checkpoint after the caller has persisted user cancellation.
        assert not task.done()
    finally:
        release.set()
        await asyncio.gather(task, return_exceptions=True)
    await store.update("chat-1", "request-1", state="cancelled")
    assert (await RecoveryStore(tmp_path).get("chat-1")).state == "cancelled"


@pytest.mark.asyncio
async def test_corrupt_authoritative_database_fails_closed(tmp_path):
    database = tmp_path / "model-recovery.db"
    database.write_bytes(b"corrupt database")
    store = RecoveryStore(tmp_path)
    with pytest.raises(sqlite3.DatabaseError):
        await store.reconcile_startup()
    assert database.read_bytes() == b"corrupt database"


@pytest.mark.asyncio
async def test_provider_native_request_allows_one_live_send_but_no_restart_replay(tmp_path):
    store = RecoveryStore(tmp_path)
    record = checkpoint().model_copy(update={"claimed_by": "runtime-1", "replay_safe": False})
    await store.create(record)
    assert await store.pending() == []
    assert await store.reserve_attempt("chat-1", "request-1", "runtime-1") is not None
    assert await store.reserve_attempt("chat-1", "request-1", "runtime-1") is None
    await store.reconcile_startup()
    assert await store.pending() == []


@pytest.mark.asyncio
@pytest.mark.parametrize("source,target", [("psh-coding", "psh-work"), ("psh-work", "psh-coding")])
async def test_fallback_keeps_turn_and_tool_checkpoint_but_cannot_bounce(tmp_path, source, target):
    store = RecoveryStore(tmp_path)
    await store.update_settings(fallback_models=[source, target])
    record = checkpoint().model_copy(
        update={
            "llm_id": source,
            "attempts": 5,
            "state": "sending",
            "claimed_by": "runtime",
            "payload": {"messages": [{"completed_tool": "result"}], "composer_preferences": {"llm_id": source}},
        }
    )
    await store.create(record)
    switched = await store.begin_fallback("chat-1", "request-1", "runtime", observed_transient_failure=True)
    assert switched is not None
    assert switched.llm_id == target
    assert switched.user_message_id == record.user_message_id
    assert switched.payload["messages"] == record.payload["messages"]
    assert switched.payload["composer_preferences"]["llm_id"] == target
    assert switched.payload["fallback_from"] == source
    assert switched.attempts == 0
    assert switched.state == "switching_model"
    assert switched.request_id != record.request_id
    await store.update("chat-1", switched.request_id, state="failed", attempts=5)
    assert await store.begin_fallback("chat-1", switched.request_id, "runtime") is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "changes",
    [
        {"attempts": 4},
        {"state": "cancelled"},
        {"state": "superseded"},
        {"replay_safe": False},
        {"claimed_by": "other-runtime"},
    ],
)
async def test_fallback_rejects_ineligible_checkpoint(tmp_path, changes):
    store = RecoveryStore(tmp_path)
    await store.update_settings(fallback_models=["psh-work"])
    record = checkpoint().model_copy(
        update={
            "llm_id": "psh-coding",
            "attempts": 5,
            "state": "sending",
            "claimed_by": "runtime",
            **changes,
        }
    )
    await store.create(record)
    assert await store.begin_fallback("chat-1", "request-1", "runtime", observed_transient_failure=True) is None


@pytest.mark.asyncio
async def test_abrupt_process_exit_preserves_reservations_and_exhaustion(tmp_path):
    """Crash after reservation, before send: restart must never reset the budget."""
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    script = r"""
import asyncio, json, os, sys
from pathlib import Path
sys.path[:0] = json.loads(sys.argv[2])
import httpx
from local_runtime.chat.durable_model_request import DurableModelRequest
from local_runtime.persistence.chat.request_recovery import RecoveryStore

async def main():
    store = RecoveryStore(Path(sys.argv[1]))
    await store.reconcile_startup()
    record = await store.claim("chat-1", "request-1", str(os.getpid()))
    if record is None:
        saved = await store.get("chat-1")
        print(json.dumps({"attempts": saved.attempts, "state": saved.state}), flush=True)
        return
    journal = DurableModelRequest(store, record, owner=str(os.getpid()), resumed=True)
    await journal.prepare([])
    await journal.before_send(httpx.Request("POST", "https://model.invalid/v1/chat"), record.attempts + 1)
    saved = await store.get("chat-1")
    print(json.dumps({"attempts": saved.attempts, "state": saved.state}), flush=True)
    # No asyncio shutdown or finally handlers: simulate abrupt daemon death.
    os._exit(73)

asyncio.run(main())
"""
    # Embedded Windows Python ignores PYTHONPATH. Pass the fixture's import
    # roots explicitly so each new process uses the same isolated dependencies.
    command = [sys.executable, "-c", script, str(tmp_path), json.dumps(sys.path)]
    for expected in range(1, 6):
        result = await asyncio.to_thread(
            subprocess.run,
            command,
            capture_output=True,
            text=True,
            timeout=30,
        )
        assert result.returncode == 73, result.stderr
        assert json.loads(result.stdout) == {"attempts": expected, "state": "sending"}
        assert (await store.get("chat-1")).attempts == expected
    result = await asyncio.to_thread(
        subprocess.run,
        command,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout) == {"attempts": 5, "state": "failed"}
    assert await store.pending() == []


@pytest.mark.asyncio
async def test_global_fallback_preference_survives_restart_and_applies_to_all_chats(tmp_path):
    store = RecoveryStore(tmp_path)
    assert await store.get_fallback_enabled() is True
    await store.update_settings(fallback_models=["psh-work"])
    await store.set_fallback_enabled(False)
    reopened = RecoveryStore(tmp_path)
    assert await reopened.get_fallback_enabled() is False
    for chat_id in ("chat-a", "chat-b"):
        await reopened.create(
            checkpoint().model_copy(
                update={
                    "chat_id": chat_id,
                    "llm_id": "psh-coding",
                    "attempts": 5,
                    "state": "sending",
                    "claimed_by": "runtime",
                }
            )
        )
        assert await reopened.begin_fallback(chat_id, "request-1", "runtime", observed_transient_failure=True) is None
    await reopened.set_fallback_enabled(True)
    assert await store.begin_fallback("chat-a", "request-1", "runtime", observed_transient_failure=True) is not None


@pytest.mark.asyncio
async def test_disabling_fallback_does_not_disable_request_retries(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.set_fallback_enabled(False)
    await store.create(checkpoint().model_copy(update={"claimed_by": "runtime"}))
    for attempt in range(1, 6):
        record = await store.reserve_attempt("chat-1", "request-1", "runtime")
        assert record.attempts == attempt
    assert await store.reserve_attempt("chat-1", "request-1", "runtime") is None


@pytest.mark.asyncio
async def test_settings_api_persists_preference_and_rejects_invalid_values(tmp_path):
    from types import SimpleNamespace

    import httpx
    from fastapi import FastAPI
    from local_runtime.chat.recovery_settings_router import router

    app = FastAPI()
    app.state.manager = SimpleNamespace(recovery_store=RecoveryStore(tmp_path))
    app.include_router(router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        url = "/api/model-recovery/settings"
        assert (await client.get(url)).json() == {"automatic_model_fallback": True, "fallback_models": []}
        response = await client.put(url, json={"automatic_model_fallback": False})
        assert response.status_code == 200
        app.state.manager.recovery_store = RecoveryStore(tmp_path)
        assert (await client.get(url)).json() == {"automatic_model_fallback": False, "fallback_models": []}
        for payload in ({}, {"automatic_model_fallback": "false"}, {"automatic_model_fallback": True, "unknown": 1}):
            assert (await client.put(url, json=payload)).status_code == 422
        assert (await client.get(url)).json() == {"automatic_model_fallback": False, "fallback_models": []}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "source,models,target",
    [
        ("psh-coding", ["psh-coding", "psh-work"], "psh-work"),
        ("psh-work", ["psh-coding", "psh-work"], "psh-coding"),
        ("gateway-other", ["psh-coding", "psh-work"], "psh-coding"),
        ("psh-coding", ["psh-coding", "psh-coding"], None),
        ("psh-coding", ["gateway-other", "psh-work"], "gateway-other"),
    ],
)
async def test_configured_fallbacks_skip_active_model(tmp_path, source, models, target):
    store = RecoveryStore(tmp_path)
    await store.update_settings(fallback_models=models)
    reopened = RecoveryStore(tmp_path)
    assert (await reopened.get_settings()).fallback_models == tuple(models)
    await reopened.create(
        checkpoint().model_copy(
            update={
                "llm_id": source,
                "attempts": 5,
                "state": "sending",
                "claimed_by": "runtime",
            }
        )
    )
    switched = await reopened.begin_fallback("chat-1", "request-1", "runtime", observed_transient_failure=True)
    assert (switched.llm_id if switched else None) == target


@pytest.mark.asyncio
async def test_old_toggle_settings_start_without_fallback_models(tmp_path):
    (tmp_path / "model-recovery-settings.json").write_text('{"automatic_model_fallback": false}')
    store = RecoveryStore(tmp_path)
    settings = await store.get_settings()
    assert settings.automatic_model_fallback is False
    assert settings.fallback_models == ()
    await store.update_settings(fallback_models=["psh-work", "psh-coding"])
    assert await store.get_fallback_enabled() is False


@pytest.mark.asyncio
async def test_fallback_skips_unavailable_first_choice(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.update_settings(fallback_models=["retired-model", "psh-work"])
    await store.create(
        checkpoint().model_copy(
            update={
                "llm_id": "psh-coding",
                "attempts": 5,
                "state": "sending",
                "claimed_by": "runtime",
            }
        )
    )
    switched = await store.begin_fallback(
        "chat-1", "request-1", "runtime", observed_transient_failure=True, eligible_models=["psh-work"]
    )
    assert switched.llm_id == "psh-work"
    # Existing per-turn limit still prevents cycling back to a prior model.
    await store.update("chat-1", switched.request_id, state="failed", attempts=5)
    assert await store.begin_fallback("chat-1", switched.request_id, "runtime") is None


@pytest.mark.asyncio
async def test_settings_api_validates_up_to_two_available_gateway_models(tmp_path):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    import httpx
    from fastapi import FastAPI
    from local_runtime.chat.recovery_settings_router import router

    app = FastAPI()
    store = RecoveryStore(tmp_path)
    registry = SimpleNamespace(
        is_available_fallback=AsyncMock(side_effect=lambda model: model in {"psh-work", "other-gateway"})
    )
    app.state.manager = SimpleNamespace(recovery_store=store, llm_registry=registry)
    app.include_router(router)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        url = "/api/model-recovery/settings"
        response = await client.put(url, json={"fallback_models": ["other-gateway", "psh-work"]})
        assert response.status_code == 200
        assert response.json()["automatic_model_fallback"] is True
        await client.put(url, json={"automatic_model_fallback": False})
        assert (await client.get(url)).json()["fallback_models"] == ["other-gateway", "psh-work"]
        for models in (["psh-work"] * 3, ["", "psh-work"], [None, "psh-work"], ["custom", "psh-work"]):
            assert (await client.put(url, json={"fallback_models": models})).status_code == 422
        assert (await store.get_settings()).fallback_models == ("other-gateway", "psh-work")
        for models in (["psh-work"], []):
            response = await client.put(url, json={"fallback_models": models})
            assert response.status_code == 200
            assert response.json()["fallback_models"] == models
        assert await store.get_fallback_enabled() is False


@pytest.mark.asyncio
async def test_checkpoint_updates_do_not_replace_files_or_rewrite_payload(tmp_path, monkeypatch):
    import sqlite3

    from local_runtime.persistence.chat import request_recovery as module

    def denied(*args, **kwargs):
        raise PermissionError(5, "Simulated Windows replacement denial")

    monkeypatch.setattr(module, "replace_jsonl_dicts", denied)
    store = RecoveryStore(tmp_path)
    record = checkpoint().model_copy(update={"payload": {"messages": ["large context" * 10000]}})
    await store.create(record)
    database = tmp_path / "model-recovery.db"
    assert database.is_file()
    with sqlite3.connect(database) as db:
        db.execute("CREATE TABLE payload_writes (n INTEGER)")
        db.execute(
            "CREATE TRIGGER track_payload AFTER UPDATE ON recovery_payloads BEGIN INSERT INTO payload_writes VALUES (1); END"
        )
    await store.claim("chat-1", "request-1", "owner")
    await store.reserve_attempt("chat-1", "request-1", "owner")
    await store.update("chat-1", "request-1", state="waiting_for_connection")
    await store.reconcile_startup()
    with sqlite3.connect(database) as db:
        assert db.execute("SELECT count(*) FROM payload_writes").fetchone()[0] == 0
    assert (await store.get("chat-1")).payload == record.payload
    assert not list((tmp_path / "model-recovery").glob("*.jsonl"))
    assert not (tmp_path / "stream-sessions.db").exists()


@pytest.mark.asyncio
async def test_unshipped_legacy_checkpoints_are_ignored(tmp_path):
    import hashlib

    legacy = tmp_path / "model-recovery"
    legacy.mkdir()
    record = checkpoint()
    path = legacy / (hashlib.sha256(record.chat_id.encode()).hexdigest() + ".jsonl")
    path.write_text(record.model_dump_json() + "\n")
    store = RecoveryStore(tmp_path)
    await store.reconcile_startup()
    assert await store.get("chat-1") is None
    assert await store.pending() == []
    assert path.read_text() == record.model_dump_json() + "\n"


@pytest.mark.asyncio
async def test_database_write_contention_waits_without_losing_checkpoint(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    db = sqlite3.connect(store.db_path)
    try:
        db.execute("BEGIN IMMEDIATE")
        task = asyncio.create_task(store.update("chat-1", "request-1", attempts=2))
        await asyncio.sleep(0.1)
        assert not task.done()
        db.rollback()
        assert (await asyncio.wait_for(task, 3)).attempts == 2
    finally:
        db.close()


@pytest.mark.asyncio
async def test_process_crash_rolls_back_state_and_payload_together(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    script = """
import os, sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute('BEGIN IMMEDIATE')
    db.execute("UPDATE recovery_checkpoints SET metadata='{}'")
    db.execute("UPDATE recovery_payloads SET payload='{}'")
    os._exit(17)
"""
    result = await asyncio.to_thread(subprocess.run, [sys.executable, "-c", script, str(store.db_path)], timeout=10)
    assert result.returncode == 17
    restarted = RecoveryStore(tmp_path)
    await restarted.reconcile_startup()
    record = await restarted.get("chat-1")
    assert record.request_id == "request-1"
    assert record.payload == checkpoint().payload
    assert len(await restarted.pending()) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["completed", "cancelled", "failed", "superseded", "model_completed"])
async def test_terminal_checkpoint_releases_payload_but_keeps_safety_metadata(tmp_path, state):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    await store.update("chat-1", "request-1", state=state, attempts=2)
    record = await store.get("chat-1")
    assert record.payload == {}
    assert record.state == state and record.attempts == 2
    with sqlite3.connect(store.db_path) as db:
        assert db.execute("SELECT count(*) FROM recovery_payloads").fetchone()[0] == 0
    assert await store.pending() == []


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["chat", "workspace"])
async def test_delete_removes_recovery_and_blocks_late_worker_recreation(tmp_path, scope):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    other = checkpoint().model_copy(update={"chat_id": "other", "workspace_id": "other-workspace"})
    await store.create(other)
    if scope == "chat":
        await store.delete_chat("chat-1")
    else:
        await store.delete_workspace("workspace-1")
    assert await store.get("chat-1") is None
    assert await store.update("chat-1", "request-1", state="sending") is None
    with pytest.raises(ValueError, match="deleted"):
        await store.create(checkpoint())
    assert (await store.get("other")).chat_id == "other"
    with sqlite3.connect(store.db_path) as db:
        assert db.execute("SELECT count(*) FROM recovery_payloads WHERE chat_id='chat-1'").fetchone()[0] == 0


@pytest.mark.asyncio
async def test_startup_does_not_load_terminal_checkpoint_payloads(tmp_path, monkeypatch):
    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    await store.update("chat-1", "request-1", state="completed")
    # Simulate retained bytes written by the earlier development implementation.
    with sqlite3.connect(store.db_path) as db:
        db.execute("INSERT INTO recovery_payloads VALUES (?, ?)", ("chat-1", '{"messages":["old input"]}'))
    original = store._load

    def guarded(db, chat_id):
        assert chat_id != "chat-1", "startup must not deserialize terminal records"
        return original(db, chat_id)

    monkeypatch.setattr(store, "_load", guarded)
    await store.reconcile_startup()
    with sqlite3.connect(store.db_path) as db:
        assert db.execute("SELECT count(*) FROM recovery_payloads").fetchone()[0] == 0


@pytest.mark.asyncio
async def test_saved_fallback_settings_are_kept_for_both_privacy_modes(tmp_path):
    import json

    (tmp_path / "model-recovery-settings.json").write_text(
        json.dumps(
            {
                "automatic_model_fallback": False,
                "fallback_models": ["psh-work", "another-gateway"],
            }
        )
    )
    settings = await RecoveryStore(tmp_path).get_settings()
    assert settings.fallback_models == ("psh-work", "another-gateway")
    assert not settings.automatic_model_fallback
    assert settings.models_for_mode(incognito=True) == ("psh-work", "another-gateway")


@pytest.mark.asyncio
async def test_incognito_fallback_skips_current_model(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.update_settings(fallback_models=["private-coding", "private-work"])
    record = checkpoint().model_copy(
        update={
            "llm_id": "private-coding",
            "attempts": 5,
            "state": "sending",
            "claimed_by": "runtime",
            "payload": {"composer_preferences": {"llm_id": "private-coding", "incognito": True}},
        }
    )
    await store.create(record)
    switched = await store.begin_fallback(
        "chat-1",
        "request-1",
        "runtime",
        observed_transient_failure=True,
        eligible_models=["private-coding", "private-work"],
    )
    assert switched.llm_id == "private-work"
    assert switched.payload["composer_preferences"]["incognito"] is True


@pytest.mark.asyncio
async def test_checkpoint_survives_a_database_that_refuses_wal(tmp_path, monkeypatch):
    """A refused journal-mode switch must not cost the user their turn.

    ``_connection`` opens a fresh connection per read and write, and changing
    journal mode needs exclusive access that ``PRAGMA busy_timeout`` does not
    wait for. Asking on every connection made concurrent chats race, and the
    loser got ``database is locked`` as a terminal "Agent stream error" on a
    chat that had done nothing wrong.
    """

    class DenyWal:
        def __init__(self, conn):
            self._conn = conn

        def execute(self, sql, *args, **kwargs):
            if isinstance(sql, str) and sql.strip().lower() == "pragma journal_mode=wal":
                raise sqlite3.OperationalError("database is locked")
            return self._conn.execute(sql, *args, **kwargs)

        def __getattr__(self, name):
            return getattr(self._conn, name)

        def __enter__(self):
            return self._conn.__enter__()

        def __exit__(self, *exc):
            return self._conn.__exit__(*exc)

    real_connect = sqlite3.connect
    monkeypatch.setattr(
        "local_runtime.persistence.chat.request_recovery.sqlite3.connect",
        lambda *args, **kwargs: DenyWal(real_connect(*args, **kwargs)),
    )

    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    assert [record.chat_id for record in await store.pending()] == ["chat-1"]


def _message(text):
    return {"kind": "request", "parts": [{"part_kind": "user-prompt", "content": text}]}


def _stored(tmp_path):
    """The raw payload row and the stored message rows of chat-1."""
    from contextlib import closing

    with closing(sqlite3.connect(tmp_path / "model-recovery.db")) as db:
        payload = db.execute("SELECT payload FROM recovery_payloads WHERE chat_id='chat-1'").fetchone()
        rows = db.execute(
            "SELECT rowid, digest FROM recovery_messages WHERE chat_id='chat-1' ORDER BY rowid"
        ).fetchall()
    return (json.loads(payload[0]) if payload else None), rows


def _with_history(messages, request_id="request-1"):
    return checkpoint().model_copy(update={"request_id": request_id, "payload": {"messages": messages, "ui": {}}})


@pytest.mark.asyncio
async def test_each_step_writes_only_the_messages_it_adds(tmp_path):
    store = RecoveryStore(tmp_path)
    history = [_message(f"m{index}") for index in range(5)]
    await store.create(_with_history(history))
    payload, rows = _stored(tmp_path)
    assert "messages" not in payload
    assert len(payload["message_digests"]) == len(rows) == 5

    # The step completes; the turn's next step reuses the stored history.
    await store.update("chat-1", "request-1", state="model_completed")
    assert _stored(tmp_path) == (None, rows)
    grown = [*history, _message("m5"), _message("m6")]
    await store.create(_with_history(grown, "request-2"))

    _, after = _stored(tmp_path)
    assert after[:5] == rows  # the same rows, not rewritten
    assert len(after) == 7
    assert (await store.get("chat-1")).payload["messages"] == grown


@pytest.mark.asyncio
async def test_dropped_messages_and_finished_turns_leave_no_history(tmp_path):
    store = RecoveryStore(tmp_path)
    await store.create(_with_history([_message("a"), _message("b")]))
    # A compaction replaced the history: what is no longer referenced goes.
    await store.create(_with_history([_message("a"), _message("c")], "request-2"))
    assert len(_stored(tmp_path)[1]) == 2

    await store.update("chat-1", "request-2", state="completed")
    assert _stored(tmp_path) == (None, [])

    await store.create(_with_history([_message("d")], "request-3"))
    await store.delete_chat("chat-1")
    assert _stored(tmp_path) == (None, [])


@pytest.mark.asyncio
async def test_scheduling_updates_never_load_the_history(tmp_path, monkeypatch):
    store = RecoveryStore(tmp_path)
    await store.create(_with_history([_message("a")]))

    def unexpected(*_args):
        raise AssertionError("scheduling loaded the message history")

    monkeypatch.setattr(RecoveryStore, "_load_messages", staticmethod(unexpected))
    await store.claim("chat-1", "request-1", "owner")
    await store.update("chat-1", "request-1", endpoint="https://gateway.example/v1")
    await store.reserve_attempt("chat-1", "request-1", "owner")
    [pending] = await store.pending()
    assert pending.payload["message_digests"] and "messages" not in pending.payload
    monkeypatch.undo()

    record = await store.get("chat-1")
    assert record.payload["messages"] == [_message("a")]
    assert (record.attempts, record.endpoint) == (1, "https://gateway.example/v1")


@pytest.mark.asyncio
async def test_inline_history_from_an_older_runtime_still_resumes(tmp_path):
    from contextlib import closing

    store = RecoveryStore(tmp_path)
    await store.create(checkpoint())
    with closing(sqlite3.connect(tmp_path / "model-recovery.db")) as db, db:
        db.execute(
            "UPDATE recovery_payloads SET payload=? WHERE chat_id='chat-1'",
            (json.dumps({"messages": [_message("old")], "ui": {}}),),
        )

    assert (await store.get("chat-1")).payload["messages"] == [_message("old")]
    await store.update("chat-1", "request-1", endpoint="https://gateway.example/v1")
    payload, rows = _stored(tmp_path)
    assert "messages" not in payload and len(rows) == 1
    assert (await store.get("chat-1")).payload["messages"] == [_message("old")]


@pytest.mark.asyncio
async def test_store_opens_its_database_once(tmp_path, monkeypatch):
    opened = []
    connect = sqlite3.connect

    def counting(*args, **kwargs):
        opened.append(args[0])
        return connect(*args, **kwargs)

    monkeypatch.setattr(sqlite3, "connect", counting)
    store = RecoveryStore(tmp_path)
    await store.create(_with_history([_message("a")]))
    await store.update("chat-1", "request-1", endpoint="https://gateway.example/v1")
    await store.get("chat-1")
    await store.pending()
    assert len(opened) == 1

    store.close()
    assert (await store.get("chat-1")).endpoint == "https://gateway.example/v1"
    assert len(opened) == 2
