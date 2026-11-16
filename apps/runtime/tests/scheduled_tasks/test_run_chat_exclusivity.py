"""A scheduled run must hold its chat's single turn slot while it runs.

The chat a run creates is not hidden: the run notification deep-links to it, and the
input-required notification asks the user to open it and answer. Someone who types
there instead of answering should queue behind the run, exactly as they would
in a chat that is already busy -- not start a second concurrent turn on top of
it.
"""

import pytest
from local_runtime.runtime.socket_server import RuntimeSocketIOServer, SchedulerChatStream

pytestmark = pytest.mark.anyio


async def test_a_running_scheduled_turn_marks_its_chat_active():
    server = RuntimeSocketIOServer()
    stream = SchedulerChatStream(server)

    await stream.begin("chat_sched", submission_id="sub", submission_payload_hash="hash")

    assert "chat_sched" in server._active_chats, (
        "handle_prompt admits a prompt whenever the chat has no active turn, "
        "so a user typing here would start a second concurrent run_prompt"
    )


async def test_the_slot_is_given_back_when_the_run_ends():
    server = RuntimeSocketIOServer()
    stream = SchedulerChatStream(server)
    await stream.begin("chat_sched", submission_id="sub", submission_payload_hash="hash")

    await stream.end("chat_sched")

    assert "chat_sched" not in server._active_chats, (
        "the chat would stay locked against prompts for the life of the runtime"
    )


async def test_a_goal_resume_the_run_kept_busy_is_handed_off_once_the_slot_is_back():
    """Resume pressed while a scheduled run held the chat is owed a turn; the
    run's end is the only thing that can start it."""

    from types import SimpleNamespace

    server = RuntimeSocketIOServer()
    server.manager = SimpleNamespace(goal_turn_owed=lambda chat_id: chat_id == "chat_sched")
    handed_off: list[tuple[str, bool]] = []

    def spawn(callback, sid, chat_id):
        handed_off.append((callback.__name__, chat_id in server._active_chats))

    server._spawn_task = spawn
    stream = SchedulerChatStream(server)
    await stream.begin("chat_sched", submission_id="sub", submission_payload_hash="hash")

    await stream.end("chat_sched")

    assert handed_off == [("_start_owed_goal_turn", False)]
