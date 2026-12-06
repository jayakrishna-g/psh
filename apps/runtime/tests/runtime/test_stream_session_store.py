from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from local_runtime.main import RuntimeSocketIOServer, create_runtime_app, sio_server
from local_runtime.persistence.sql.stream_session_store import (
    CachedStreamSessionStore,
    SqliteStreamSessionStore,
)
from starlette.testclient import TestClient
from cairnly_sdk.client.session import (
    StreamSessionState,
    StreamStatus,
)
from cairnly_sdk.client.ws_protocol import ElicitationResponseMessage


def test_runtime_factory_uses_sqlite_stream_sessions(
    runtime_settings,
    tmp_path: Path,
) -> None:
    stream_session_db = tmp_path / "data" / "stream-sessions.db"

    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        assert client.get("/health").status_code == 200
        assert isinstance(sio_server.stream_store, CachedStreamSessionStore)
        assert sio_server.stream_store.path == stream_session_db
        assert stream_session_db.is_file()

    assert not (tmp_path / "data" / "stream-sessions").exists()


@pytest.mark.asyncio
async def test_runtime_replays_elicitation_from_standalone_db_after_restart(
    tmp_path: Path,
) -> None:
    stream_db = tmp_path / "stream-sessions.db"
    first_store = CachedStreamSessionStore(
        await SqliteStreamSessionStore.open(stream_db, owner_id="runtime-1"),
        debounce_seconds=60,
    )
    state = StreamSessionState(
        stream_id="stream-1",
        chat_id="chat-1",
        mode="edit",
        prompt_committed=True,
        user_message_id="msg-user-1",
    )
    first = RuntimeSocketIOServer()
    first.stream_store = first_store
    first.sio.emit = AsyncMock()
    await first_store.create(state)
    await first.emit_stream_event(
        "chat-1",
        "elicitation_request",
        {
            "elicitation_id": "elicit-1",
            "server_alias": "calendar",
            "mode": "form",
            "message": "Which date?",
            "requested_schema": {"type": "object"},
        },
    )
    # The critical-event barrier above must make the pending form visible to a
    # new owner even though the ordinary debounce interval has not elapsed.
    await first_store.close()

    restarted_store = CachedStreamSessionStore(
        await SqliteStreamSessionStore.open(stream_db, owner_id="runtime-2")
    )

    captured: dict[str, object] = {}

    class _Manager:
        async def resume_pending_elicitation(
            self, chat_id, request, response, *, user_message_id, mode
        ):
            captured.update(
                chat_id=chat_id,
                request=request,
                response=response,
                user_message_id=user_message_id,
                mode=mode,
            )
            yield {"type": "done"}

    restarted = RuntimeSocketIOServer()
    restarted.stream_store = restarted_store
    restarted.manager = _Manager()
    restarted.sio.emit = AsyncMock()
    restarted._start_next_queued_prompt = AsyncMock(return_value=False)

    await restarted.handle_elicitation_response(
        "fresh-sid",
        ElicitationResponseMessage(
            elicitation_id="elicit-1",
            action="accept",
            content={"date": "2026-09-02"},
        ),
    )

    assert captured["chat_id"] == "chat-1"
    assert captured["request"].message == "Which date?"
    assert captured["response"].content == {"date": "2026-09-02"}
    assert captured["user_message_id"] == "msg-user-1"
    assert captured["mode"] == "edit"
    restarted.sio.emit.assert_awaited_once_with(
        "done",
        {"type": "done", "chat_id": "chat-1", "stream_id": "stream-1", "seq": 2},
        room="chat:chat-1",
    )
    terminal = await restarted_store.load("chat-1")
    assert terminal is not None
    assert terminal.status == StreamStatus.done
    assert terminal.pending_deferred is None
    # The resumed turn released the chat, so queued work may start.
    restarted._start_next_queued_prompt.assert_awaited_once_with("", "chat-1")
    await restarted_store.close()
