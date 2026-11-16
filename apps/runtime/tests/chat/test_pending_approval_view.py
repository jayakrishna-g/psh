"""``get_chat`` surfaces a suspended deferred interaction on reload.

A turn paused awaiting the client when the runtime last stopped leaves a durable
sidecar. ``_resolve_pending_deferred`` (used by the ``get_chat`` route) turns it
into a ``PendingInteractionView`` (kind-tagged) so a freshly reloaded client
re-renders the card and can respond — driving the resume path.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.chat.http_router import _resolve_pending_deferred
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel
from local_runtime.persistence.sql.session import (
    create_engine,
    create_session_factory,
    init_tables,
)
from local_runtime.schemas.storage import PendingApproval
from pydantic_ai.messages import ModelResponse, TextPart


@pytest.fixture
async def store(tmp_path: Path) -> AsyncIterator[MessageStore]:
    engine = await create_engine(tmp_path / "index.db")
    await init_tables(engine)
    sessionmaker = create_session_factory(engine)
    async with sessionmaker() as session:
        session.add(WorkspaceModel(id="ws1", workspace_root="/tmp/ws1", client_context={}))
        await session.flush()
        session.add(ChatModel(id="chat1", user_id="user1", workspace_id="ws1", title="T"))
        await session.commit()
    store = MessageStore(data_root=tmp_path, sessionmaker=sessionmaker)
    await store.init_chat(workspace_id="ws1", chat_id="chat1")
    try:
        yield store
    finally:
        await engine.dispose()


async def test_no_sidecar_yields_no_pending_deferred(store: MessageStore) -> None:
    manager = SimpleNamespace(message_store=store)
    view = await _resolve_pending_deferred(
        manager=manager, workspace_id="ws1", chat_id="chat1"
    )
    assert view is None


async def test_sidecar_surfaces_as_pending_deferred_view(store: MessageStore) -> None:
    await store.write_pending_approval(
        workspace_id="ws1",
        chat_id="chat1",
        pending=PendingApproval(
            request_id="req-42",
            wire_tool_calls=[
                {"tool_call_id": "call-1", "tool_name": "write_file", "args": {}}
            ],
            deferred_messages=store.dump_messages([ModelResponse(parts=[TextPart(content="x")])]),
        ),
    )
    manager = SimpleNamespace(message_store=store)

    view = await _resolve_pending_deferred(
        manager=manager, workspace_id="ws1", chat_id="chat1"
    )

    assert view is not None
    # Kind-tagged; shape matches the live snapshot so the client reuses its card.
    assert view.kind == "approval"
    assert view.request_id == "req-42"
    assert view.tool_calls[0]["tool_call_id"] == "call-1"
    assert view.tool_calls[0]["tool_name"] == "write_file"


async def test_old_shape_sidecar_without_kind_defaults_to_approval(
    store: MessageStore, tmp_path: Path
) -> None:
    """Back-compat: a sidecar written before the ``kind`` field validates to
    ``kind="approval"`` and still surfaces on reload."""
    from local_runtime.persistence.files.file_layout import chat_pending_path

    path = chat_pending_path(tmp_path, "ws1", "chat1")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        '{"request_id":"req-old","wire_tool_calls":'
        '[{"tool_call_id":"c1","tool_name":"execute"}],'
        '"deferred_messages":[],"user_message_id":null,"created_at":null}'
    )

    pending = await store.read_pending_approval(workspace_id="ws1", chat_id="chat1")
    assert pending is not None and pending.kind == "approval"

    view = await _resolve_pending_deferred(
        manager=SimpleNamespace(message_store=store), workspace_id="ws1", chat_id="chat1"
    )
    assert view is not None and view.kind == "approval" and view.request_id == "req-old"


async def test_expired_questions_stay_hidden_when_mixed_approval_is_reloaded(store):
    await store.write_pending_approval(workspace_id='ws1', chat_id='chat1', pending=PendingApproval(
        request_id='mixed', wire_tool_calls=[
            {'tool_call_id': 'q', 'tool_name': 'ask_user_question', 'question_timed_out': True},
            {'tool_call_id': 'cmd', 'tool_name': 'execute', 'args': {}},
        ], deferred_messages=store.dump_messages([ModelResponse(parts=[TextPart(content='x')])]),
    ))
    view = await _resolve_pending_deferred(manager=SimpleNamespace(message_store=store), workspace_id='ws1', chat_id='chat1')
    assert [call['tool_call_id'] for call in view.tool_calls] == ['cmd']
