from __future__ import annotations

import asyncio
from pathlib import Path

import pytest
from local_runtime.persistence.sql.stream_session_store import (
    CachedStreamSessionStore,
    SqliteStreamSessionStore,
)
from cairnly_sdk.client.session import (
    PendingInteractionKind,
    StreamSessionState,
    StreamStatus,
    apply_event,
)


@pytest.mark.asyncio
async def test_restart_retains_partial_snapshot_as_interrupted(tmp_path: Path) -> None:
    path = tmp_path / "stream-sessions.db"
    writer = await SqliteStreamSessionStore.open(path, owner_id="runtime-1")
    state = StreamSessionState(stream_id="stream-1", chat_id="chat-1")
    apply_event(state, "text_delta", {"text": "partial answer"})
    await writer.create(state)
    await writer.close()

    restarted = await SqliteStreamSessionStore.open(path, owner_id="runtime-2")
    loaded = await restarted.load("chat-1")

    assert loaded is not None
    assert loaded.status == StreamStatus.error
    assert loaded.assistant_content == "partial answer"
    assert loaded.error == SqliteStreamSessionStore.INTERRUPTED_ERROR
    assert loaded.error_code == "stream_interrupted"
    # The conversion itself is durable and idempotent for later reconnects.
    assert (await restarted.load("chat-1")).seq == loaded.seq
    await restarted.close()


@pytest.mark.asyncio
async def test_subagent_activity_stays_in_memory(tmp_path: Path) -> None:
    durable = await SqliteStreamSessionStore.open(tmp_path / "stream-sessions.db", owner_id="rt")
    store = CachedStreamSessionStore(durable, debounce_seconds=0)
    state = StreamSessionState(stream_id="stream-1", chat_id="chat-1")
    await store.create(state)
    apply_event(
        state,
        "sub_agent_event",
        {"task_id": "child", "kind": "text_delta", "text": "child output " * 1000},
    )
    await store.save(state)
    await store.flush("chat-1")

    # Reconnects in this process restore the panel; the row stays small.
    assert "child" in (await store.load("chat-1")).sub_agent_tasks
    assert (await durable.load("chat-1")).sub_agent_tasks == {}
    await durable.close()


@pytest.mark.asyncio
async def test_restart_preserves_and_finds_pending_elicitation(tmp_path: Path) -> None:
    path = tmp_path / "stream-sessions.db"
    writer = await SqliteStreamSessionStore.open(path, owner_id="runtime-1")
    state = StreamSessionState(
        stream_id="stream-elicit",
        chat_id="chat-elicit",
        user_message_id="msg-user-1",
        prompt_committed=True,
        mode="edit",
    )
    apply_event(
        state,
        "elicitation_request",
        {
            "elicitation_id": "elicit-1",
            "server_alias": "calendar",
            "mode": "form",
            "message": "Which date?",
            "requested_schema": {"type": "object"},
        },
    )
    await writer.create(state)
    await writer.close()

    restarted = await SqliteStreamSessionStore.open(path, owner_id="runtime-2")
    loaded = await restarted.find_pending_interaction("elicit-1")

    assert loaded is not None
    assert loaded.status == StreamStatus.eliciting
    assert loaded.user_message_id == "msg-user-1"
    assert loaded.mode == "edit"
    assert loaded.pending_deferred is not None
    assert loaded.pending_deferred.kind == PendingInteractionKind.elicitation
    assert await restarted.pending_chat_ids(PendingInteractionKind.elicitation) == {"chat-elicit"}
    await restarted.close()


@pytest.mark.asyncio
async def test_restart_preserves_and_finds_pending_approval(tmp_path: Path) -> None:
    path = tmp_path / "stream-sessions.db"
    writer = await SqliteStreamSessionStore.open(path, owner_id="runtime-1")
    state = StreamSessionState(stream_id="stream-approval", chat_id="chat-approval")
    apply_event(
        state,
        "approval_request",
        {
            "request_id": "approval-1",
            "tool_calls": [{"tool_call_id": "call-1", "tool_name": "write_file"}],
        },
    )
    await writer.create(state)
    await writer.close()

    restarted = await SqliteStreamSessionStore.open(path, owner_id="runtime-2")
    loaded = await restarted.find_pending_interaction("approval-1")

    assert loaded is not None
    assert loaded.status == StreamStatus.awaiting_client
    assert loaded.pending_deferred is not None
    assert loaded.pending_deferred.kind == PendingInteractionKind.approval
    assert await restarted.pending_chat_ids(PendingInteractionKind.approval) == {
        "chat-approval"
    }
    await restarted.close()


@pytest.mark.asyncio
async def test_restart_bounds_a_stream_that_resumed_past_its_approval(
    tmp_path: Path,
) -> None:
    """A turn that resumed past its approval is not awaiting the client.

    Issue #357: the user approved, the turn carried on, and the runtime then
    restarted. `pending_deferred` still named the approval, because an approval
    clears only on a terminal event or on the tool result that answers it, and
    the rebuild-and-resume path emits neither -- it emits
    `model_request_reset`. The restart read that stale interaction as "the user
    can still answer this", left the stream non-terminal, and the client was
    served a live-looking turn that nothing would ever finish: no `done`, no
    `error`, a spinner for 217 minutes until someone pressed Stop.
    """

    path = tmp_path / "stream-sessions.db"
    writer = await SqliteStreamSessionStore.open(path, owner_id="runtime-1")
    state = StreamSessionState(stream_id="stream-357", chat_id="chat-357")
    apply_event(
        state,
        "approval_request",
        {
            "request_id": "approval-1",
            "tool_calls": [{"tool_call_id": "call-1", "tool_name": "execute"}],
        },
    )
    assert state.status == StreamStatus.awaiting_client
    # Approved: the agent was invalidated, so the turn resumes by being rebuilt
    # and asking the model again.
    apply_event(state, "model_request_reset", {"content": "", "content_parts": []})
    assert state.status == StreamStatus.streaming
    assert state.pending_deferred is None, "the answered approval does not outlive its answer"
    await writer.create(state)
    await writer.close()

    restarted = await SqliteStreamSessionStore.open(path, owner_id="runtime-2")
    loaded = await restarted.load("chat-357")

    assert loaded is not None
    assert loaded.status == StreamStatus.error, "a dead turn must not look live"
    assert loaded.error_code == "stream_interrupted"
    await restarted.close()


@pytest.mark.asyncio
async def test_restart_bounds_a_streaming_turn_with_a_stale_interaction(
    tmp_path: Path,
) -> None:
    """The same guarantee, without relying on the clear above.

    Belt and braces for issue #357: even handed a row whose `pending_deferred`
    still names an approval, a stream whose status says it is `streaming` is
    not parked on the client and has to be bounded. The status and the
    interaction can disagree, and the status is the one that says whether
    anyone is being waited on.
    """

    path = tmp_path / "stream-sessions.db"
    writer = await SqliteStreamSessionStore.open(path, owner_id="runtime-1")
    state = StreamSessionState(stream_id="stream-stale", chat_id="chat-stale")
    apply_event(
        state,
        "approval_request",
        {"request_id": "a-1", "tool_calls": [{"tool_call_id": "c-1", "tool_name": "execute"}]},
    )
    # Hand-rolled rather than driven through `apply_event`, so this still fails
    # if the clear above is removed *and* someone writes such a row directly.
    state.status = StreamStatus.streaming
    await writer.create(state)
    await writer.close()

    restarted = await SqliteStreamSessionStore.open(path, owner_id="runtime-2")
    loaded = await restarted.load("chat-stale")

    assert loaded is not None
    assert loaded.status == StreamStatus.error
    assert loaded.pending_deferred is None
    await restarted.close()


@pytest.mark.asyncio
async def test_a_sibling_tool_result_does_not_strand_a_live_form(
    tmp_path: Path,
) -> None:
    """A pending elicitation survives a sibling tool finishing beside it.

    The status gate for issue #357 assumes status and interaction only
    disagree in the stale direction. They can disagree the other way too:
    with parallel tool calls, a sibling's `tool_result` deliberately leaves a
    pending elicitation alone -- no `call_id` links a form to a tool call --
    but it used to put the status back to `streaming` regardless. A process
    death in that window read the status, bounded the stream, and the form
    went with it.

    That loss is not recoverable the way an approval is. Elicitation resume
    goes through `find_pending_interaction` and nothing else, so this row is
    the only record that the user still has a form open.
    """

    path = tmp_path / "stream-sessions.db"
    writer = await SqliteStreamSessionStore.open(path, owner_id="runtime-1")
    state = StreamSessionState(stream_id="stream-form", chat_id="chat-form")
    # Two calls in flight: one of them raises the form, the other is the
    # sibling. Which is which is not on the wire, so the form is held until
    # the last of them returns.
    apply_event(
        state,
        "tool_call",
        {"call_id": "asker-1", "name": "ask", "input": {}},
    )
    apply_event(
        state,
        "tool_call",
        {"call_id": "sibling-1", "name": "execute", "input": {}},
    )
    apply_event(
        state,
        "elicitation_request",
        {"elicitation_id": "form-1", "message": "which branch?"},
    )
    assert state.status == StreamStatus.eliciting
    # The sibling finishes while the form is still on screen.
    apply_event(
        state,
        "tool_result",
        {"call_id": "sibling-1", "name": "execute", "output": "done"},
    )
    assert state.status == StreamStatus.eliciting, "the form is still waiting on the user"
    assert state.pending_deferred is not None
    await writer.create(state)
    await writer.close()

    restarted = await SqliteStreamSessionStore.open(path, owner_id="runtime-2")
    loaded = await restarted.load("chat-form")

    assert loaded is not None
    assert loaded.status == StreamStatus.eliciting, "a live form must not be bounded"
    assert loaded.pending_deferred is not None
    assert loaded.pending_deferred.kind is PendingInteractionKind.elicitation
    # The only path elicitation resume has is this lookup.
    found = await restarted.find_pending_interaction("form-1")
    assert found is not None and found.chat_id == "chat-form"
    await restarted.close()


@pytest.mark.asyncio
async def test_an_answered_form_does_not_keep_a_dead_turn_alive(
    tmp_path: Path,
) -> None:
    """A form's lifetime is the lifetime of the tool that raised it.

    Nothing on the wire says a form was answered -- `elicitation_response` is
    a message the client sends, not an event the reducer sees -- so the form
    used to sit on the row until the turn ended. Once the status followed the
    interaction, that stale pair told a restart the dead turn was still
    answerable: issue #357 again, from the other side, and over the whole rest
    of the turn rather than one event.

    The tool that raised it is one of the calls that were in flight, so the
    form is cleared when the last of those returns.
    """

    path = tmp_path / "stream-sessions.db"
    writer = await SqliteStreamSessionStore.open(path, owner_id="runtime-1")
    state = StreamSessionState(stream_id="stream-answered", chat_id="chat-answered")
    apply_event(state, "tool_call", {"call_id": "asker-1", "name": "ask", "input": {}})
    apply_event(
        state,
        "elicitation_request",
        {"elicitation_id": "form-1", "message": "which branch?"},
    )
    assert state.status == StreamStatus.eliciting
    # The asking tool returns, so the form has been dealt with.
    apply_event(
        state, "tool_result", {"call_id": "asker-1", "name": "ask", "output": "main"}
    )
    apply_event(state, "text_delta", {"text": "carrying on"})

    assert state.pending_deferred is None, "an answered form does not outlive its tool"
    assert state.status == StreamStatus.streaming
    await writer.create(state)
    await writer.close()

    restarted = await SqliteStreamSessionStore.open(path, owner_id="runtime-2")
    loaded = await restarted.load("chat-answered")

    assert loaded is not None
    assert loaded.status == StreamStatus.error, "a dead turn must not look live"
    assert loaded.error_code == "stream_interrupted"
    await restarted.close()


@pytest.mark.asyncio
async def test_a_rollback_does_not_destroy_a_live_form(tmp_path: Path) -> None:
    """`model_request_reset` has two sources, and only one of them resolves.

    The resume path emits it once an approval has been answered, which is why
    it clears the interaction (issue #357). A retry or a rate-limit rollback
    emits the same event and re-asks the model with the form still on screen.
    Clearing there would destroy the only durable record of that form, and
    elicitation resume has nothing else to go on.
    """

    path = tmp_path / "stream-sessions.db"
    writer = await SqliteStreamSessionStore.open(path, owner_id="runtime-1")
    state = StreamSessionState(stream_id="stream-rollback", chat_id="chat-rollback")
    apply_event(state, "tool_call", {"call_id": "asker-1", "name": "ask", "input": {}})
    apply_event(
        state, "elicitation_request", {"elicitation_id": "form-9", "message": "pick"}
    )
    apply_event(state, "model_request_reset", {"content": "", "content_parts": []})

    assert state.pending_deferred is not None, "the form is still on screen"
    assert state.status == StreamStatus.eliciting
    await writer.create(state)
    await writer.close()

    restarted = await SqliteStreamSessionStore.open(path, owner_id="runtime-2")
    loaded = await restarted.load("chat-rollback")

    assert loaded is not None
    assert loaded.status == StreamStatus.eliciting, "a live form must not be bounded"
    found = await restarted.find_pending_interaction("form-9")
    assert found is not None and found.chat_id == "chat-rollback"
    await restarted.close()


@pytest.mark.asyncio
async def test_a_sibling_tool_result_still_unparks_a_turn_with_nothing_pending(
    tmp_path: Path,
) -> None:
    """The guard is about pending questions, not about tool results.

    A `tool_result` with no interaction outstanding -- the ordinary case, and
    the case where the result answered the only approval there was -- still
    puts the turn back to `streaming`, so a turn nobody is waiting on is
    still bounded by a restart.
    """

    path = tmp_path / "stream-sessions.db"
    writer = await SqliteStreamSessionStore.open(path, owner_id="runtime-1")
    state = StreamSessionState(stream_id="stream-plain", chat_id="chat-plain")
    apply_event(
        state,
        "approval_request",
        {
            "request_id": "approval-1",
            "tool_calls": [{"tool_call_id": "call-1", "tool_name": "execute"}],
        },
    )
    assert state.status == StreamStatus.awaiting_client
    # The result that answers the approval clears it, so the turn un-parks.
    apply_event(
        state,
        "tool_result",
        {"call_id": "call-1", "name": "execute", "output": "ok"},
    )
    assert state.pending_deferred is None
    assert state.status == StreamStatus.streaming
    await writer.create(state)
    await writer.close()

    restarted = await SqliteStreamSessionStore.open(path, owner_id="runtime-2")
    loaded = await restarted.load("chat-plain")

    assert loaded is not None
    assert loaded.status == StreamStatus.error, "a dead turn must not look live"
    assert loaded.error_code == "stream_interrupted"
    await restarted.close()


@pytest.mark.asyncio
async def test_terminal_snapshots_expire_and_parallel_chats_stay_isolated(
    tmp_path: Path,
) -> None:
    now = [100.0]
    store = await SqliteStreamSessionStore.open(
        tmp_path / "stream-sessions.db",
        owner_id="runtime-1",
        terminal_ttl_seconds=5,
        clock=lambda: now[0],
    )
    state_a = StreamSessionState(stream_id="stream-a", chat_id="chat-a")
    state_b = StreamSessionState(stream_id="stream-b", chat_id="chat-b")
    apply_event(state_a, "done", {})
    apply_event(state_b, "text_delta", {"text": "still running"})
    await asyncio.gather(store.create(state_a), store.create(state_b))

    assert (await store.load("chat-a")).status == StreamStatus.done
    assert (await store.load("chat-b")).assistant_content == "still running"

    now[0] = 106.0
    assert await store.load("chat-a") is None
    assert (await store.load("chat-b")).status == StreamStatus.streaming
    await store.close()


@pytest.mark.asyncio
async def test_cache_serves_latest_state_before_debounce_and_flushes_on_barrier(
    tmp_path: Path,
) -> None:
    path = tmp_path / "stream-sessions.db"
    durable = await SqliteStreamSessionStore.open(path, owner_id="runtime-1")
    store = CachedStreamSessionStore(durable, debounce_seconds=60)
    state = StreamSessionState(stream_id="stream-1", chat_id="chat-1")
    await store.create(state)
    apply_event(state, "text_delta", {"text": "latest in memory"})
    await store.save(state)

    assert (await store.load("chat-1")).assistant_content == "latest in memory"
    assert (await durable.load("chat-1")).assistant_content == ""

    await store.flush("chat-1")
    assert (await durable.load("chat-1")).assistant_content == "latest in memory"
    await store.close()


@pytest.mark.asyncio
async def test_stale_sequence_cannot_overwrite_newer_snapshot(tmp_path: Path) -> None:
    store = await SqliteStreamSessionStore.open(
        tmp_path / "stream-sessions.db", owner_id="runtime-1"
    )
    newer = StreamSessionState(stream_id="stream-1", chat_id="chat-1", seq=5)
    newer.assistant_content = "newer"
    stale = StreamSessionState(stream_id="stream-1", chat_id="chat-1", seq=4)
    stale.assistant_content = "stale"

    await store.save(newer)
    await store.save(stale)

    assert (await store.load("chat-1")).assistant_content == "newer"
    await store.close()
