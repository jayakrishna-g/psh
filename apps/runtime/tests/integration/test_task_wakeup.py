"""Task completion traverses real Console, chat admission and durable FIFO."""

from __future__ import annotations

import asyncio
import json
import os
import shlex
import subprocess
import sys

import pytest
from local_runtime.chat.agent import ChatAgentState
from local_runtime.harness.task_listener import BackgroundTaskListener
from local_runtime.main import RuntimeSocketIOServer
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.sql.prompt_queue_store import SqlitePromptQueueStore
from pydantic_ai.models.function import DeltaToolCall
from cairnly_sdk.client.session import StreamStatus
from cairnly_sdk.client.ws_protocol import PromptMessage

from tests.integration.test_parallel_chat_admission import (
    _seed_chats,
    _use_model,
    admission_manager,  # noqa: F401 - shared production-manager fixture
)


def _latest_prompt(messages) -> str:
    # Providers merge consecutive user requests. Select the latest actionable
    # input while ignoring Runtime's generated delivery context.
    from pydantic_ai.messages import ModelRequest, UserPromptPart
    return next(
        part.content
        for message in reversed(messages) if isinstance(message, ModelRequest)
        for part in reversed(message.parts) if isinstance(part, UserPromptPart)
        and isinstance(part.content, str)
        and not part.content.startswith(('<runtime_context kind="steering"', '<runtime_context kind="steering_wakeup"'))
    )


def new_notifications(messages, seen):
    from xml.etree import ElementTree as ET

    from pydantic_ai.messages import UserPromptPart
    # A steered update is its delivery context followed by the notification.
    updates = []
    event_id = None
    for message in messages:
        for part in message.parts:
            if not isinstance(part, UserPromptPart) or not isinstance(part.content, str):
                continue
            if part.content.startswith('<runtime_context kind="steering"'):
                event_id = ET.fromstring(part.content).find('message').attrib['event_id']
                continue
            if part.content.startswith('<runtime_context kind="task_notification"') and event_id:
                if event_id not in seen:
                    seen.add(event_id)
                    updates.append(part.content)
            event_id = None
    return updates


def notification_payload(prompt):
    from xml.etree import ElementTree as ET

    task = ET.fromstring(prompt).find("task")
    return {"task_id": task.attrib["id"], **task.attrib, **{item.tag: item.text for item in task}}


async def eventually(predicate):
    async with asyncio.timeout(15):
        while not predicate():
            await asyncio.sleep(0.01)


@pytest.fixture
async def wakeup_runtime(admission_manager, seeded, tmp_path, monkeypatch):  # noqa: F811
    manager = admission_manager
    server = RuntimeSocketIOServer(
        prompt_queue_store=SqlitePromptQueueStore(seeded.session_factory)
    )
    server.manager = manager
    manager.task_listener = BackgroundTaskListener(server.submit_task_wakeup)
    manager._emit_stream_event = server.emit_to_chat
    await _seed_chats(seeded, tmp_path, ["listen-chat"], ["listen-workspace"])
    release = tmp_path / "release-task"
    args = [
        sys.executable,
        "-u",
        "-c",
        (
            "from pathlib import Path; import time; print('started',flush=True); "
            f"gate=Path({str(release)!r}); exec('while not gate.exists(): time.sleep(.01)'); "
            "print('finished',flush=True)"
        ),
    ]
    command = subprocess.list2cmdline(args) if os.name == "nt" else shlex.join(args)
    prompts = []
    busy_entered, busy_release = asyncio.Event(), asyncio.Event()
    calls = 0

    async def respond(messages, info):
        nonlocal calls
        step = calls
        calls += 1
        if step < 2:
            yield {
                0: DeltaToolCall(
                    name="run_in_background" if step == 0 else "task_listen",
                    json_args=json.dumps(
                        {"command": command} if step == 0 else {"shell_id": "bg_1"}
                    ),
                    tool_call_id=f"listen-{step}",
                )
            }
        elif step == 2:
            yield "Listening for completion."
        else:
            prompt = _latest_prompt(messages)
            prompts.append(prompt)
            if prompt == "busy turn":
                yield "Working. "
                busy_entered.set()
                await busy_release.wait()
            yield (
                "Woken up."
                if prompt.startswith('<runtime_context kind="task_notification"')
                else "User turn complete."
            )

    _use_model(manager, monkeypatch, respond)
    ack = await server._submit_prompt(
        "test-client", PromptMessage(chat_id="listen-chat", prompt="Launch and listen")
    )
    assert ack.accepted
    await eventually(lambda: calls == 3 and "listen-chat" not in server._active_chats)
    agent = manager.chat_agents.get("listen-chat")
    assert agent is not None
    assert manager.task_listener.has_listeners("listen-chat")
    try:
        yield server, manager, agent, release, prompts, busy_entered, busy_release
    finally:
        busy_release.set()
        await server.close()


async def finish_task(agent, release):
    release.touch()
    await eventually(lambda: not agent.background_task_snapshots()[0]["running"])


async def assert_one_wakeup(server, manager, prompts):
    await eventually(
        lambda: any(p.startswith('<runtime_context kind="task_notification"') for p in prompts)
        and "listen-chat" not in server._active_chats
    )
    await manager._poll_background_counts()
    assert sum(p.startswith('<runtime_context kind="task_notification"') for p in prompts) == 1
    assert not manager.task_listener.has_listeners("listen-chat")
    assert await manager.steering_queue.list("listen-chat") == []
    assert await server.prompt_queue_store.list("listen-chat") == []
    history = await manager.message_store.read_ui_history(
        workspace_id="listen-workspace", chat_id="listen-chat"
    )
    history = load_for_ui(history, chat_id="listen-chat")
    assert "runtime_context" not in str(history)
    assert any(
        message["role"] == "status" and message["metadata"].get("kind") == "runtime_event"
        for message in history
    )
    assert "Woken up." in str(history)


async def test_a_scheduled_run_lasts_until_the_task_it_watches_reports(
    admission_manager, seeded, tmp_path, monkeypatch  # noqa: F811
):
    """End to end: a run's turn starts a build and ends watching it, as any
    chat would. The build's update reaches the scheduler instead of starting a
    turn of its own, and the run finishes once, after that turn."""
    from local_runtime.persistence.sql.scheduler_store import SchedulerTaskStore
    from local_runtime.runtime.socket_server import SchedulerChatStream
    from local_runtime.scheduled_tasks import agent_tools
    from local_runtime.scheduled_tasks.service import SchedulerService

    from tests.scheduled_tasks.fakes import FakePublisher

    manager = admission_manager
    server = RuntimeSocketIOServer(prompt_queue_store=SqlitePromptQueueStore(seeded.session_factory))
    server.manager = manager
    manager.task_listener = BackgroundTaskListener(server.submit_task_wakeup)
    manager._emit_stream_event = server.emit_to_chat
    # An earlier chat gives the workspace its model, as a person's would.
    await _seed_chats(seeded, tmp_path, ["earlier-chat"], ["sched-workspace"])
    release = tmp_path / "release-build"
    args = [
        sys.executable,
        "-u",
        "-c",
        (
            f"from pathlib import Path; import time; gate=Path({str(release)!r}); "
            "exec('while not gate.exists(): time.sleep(.01)'); print('built',flush=True)"
        ),
    ]
    command = subprocess.list2cmdline(args) if os.name == "nt" else shlex.join(args)
    calls = 0
    later_prompts: list[str] = []

    async def respond(messages, info):
        nonlocal calls
        step = calls
        calls += 1
        if step < 2:
            yield {
                0: DeltaToolCall(
                    name="run_in_background" if step == 0 else "task_listen",
                    json_args=json.dumps({"command": command} if step == 0 else {"shell_id": "bg_1"}),
                    tool_call_id=f"build-{step}",
                )
            }
        elif step == 2:
            yield "Watching the build."
        else:
            later_prompts.append(_latest_prompt(messages))
            yield "The build finished."

    _use_model(manager, monkeypatch, respond)
    publisher = FakePublisher()
    service = SchedulerService(
        store=SchedulerTaskStore(seeded.session_factory),
        session_manager=manager,
        settings=manager.settings,
        publisher=publisher,
        chat_stream=SchedulerChatStream(server),
    )
    monkeypatch.setattr(agent_tools, "_service", service)
    task = await service.store.create(
        workspace_id="sched-workspace",
        title="Nightly build",
        prompt="Build it and report",
        schedule_type="manual",
        delivery="silent",
        status="active",
    )
    run = asyncio.create_task(service._execute(task.id, manual=True))
    try:
        await eventually(lambda: calls == 3)
        (row,) = await service.store.list_runs(task.id)
        agent = manager.chat_agents.get(row.chat_id)
        await eventually(lambda: manager.task_listener.has_listeners(row.chat_id))
        await eventually(lambda: row.chat_id not in server._active_chats)
        # The turn ended watching the build; the run did not.
        assert not run.done()
        assert row.outcome == "running"
        assert publisher.published == []

        release.touch()
        await eventually(lambda: not agent.background_task_snapshots()[0]["running"])
        await manager._poll_background_counts()
        await asyncio.wait_for(run, 30)
    finally:
        if not run.done():
            run.cancel()
        await server.close()

    assert len(later_prompts) == 1, "the update ran as one turn, the run's"
    assert later_prompts[0].startswith('<runtime_context kind="task_notification"')
    (finished,) = await service.store.list_runs(task.id)
    assert finished.outcome == "success"
    # The scheduler ran that turn, so it is part of the run's record.
    assert "resumed" in [entry["kind"] for entry in finished.detail]
    assert [p["outcome"] for p in publisher.published] == ["success"]


async def test_finished_task_starts_new_turn_without_a_connected_client(wakeup_runtime):
    server, manager, agent, release, prompts, *_ = wakeup_runtime
    # A pending listener pins the original backend through the idle-cache sweep.
    backend = agent._backend
    await agent.suspend()
    assert agent.state == ChatAgentState.IDLE
    assert agent._backend is backend
    original_command = agent.background_task_snapshots()[0]["command"]
    await finish_task(agent, release)
    await manager._poll_background_counts()
    await assert_one_wakeup(server, manager, prompts)
    assert 'id="bg_1" event="exit" status="completed"' in prompts[0]
    assert "<exit_code>0</exit_code>" in prompts[0]
    assert "started\nfinished" in backend.read_background("bg_1").stdout
    records = load_for_ui(await manager.message_store.read_ui_history(
        workspace_id="listen-workspace", chat_id="listen-chat",
    ), chat_id="listen-chat")
    marker = next(record for record in records if record.get("metadata", {}).get("runtime_event", {}).get("kind") == "steering_wakeup")
    causes = marker["metadata"]["runtime_event"].get("tasks") or []
    assert len(causes) == 1
    assert causes[0]["task_id"] == "bg_1"
    assert causes[0]["kind"] == "shell"
    assert causes[0]["label"] == original_command
    assert causes[0]["event"] == "exit"
    assert causes[0]["summary"] == "Task bg_1 completed (exit code 0)."


async def test_wakeup_precedes_queued_user_at_first_available_request(wakeup_runtime):
    server, manager, agent, release, prompts, entered, unblock = wakeup_runtime
    await server._submit_prompt(
        "test-client", PromptMessage(chat_id="listen-chat", prompt="busy turn")
    )
    await asyncio.wait_for(entered.wait(), 15)
    ack = await server._submit_prompt(
        "test-client",
        PromptMessage(chat_id="listen-chat", prompt="queued user message", enqueue=True),
    )
    assert ack.accepted
    await finish_task(agent, release)
    await manager._poll_background_counts()
    queued = await server.prompt_queue_store.list("listen-chat")
    assert [item.prompt for item in queued][0] == "queued user message"
    assert len(queued) == 1
    assert len(await manager.steering_queue.list("listen-chat")) == 1
    assert prompts == ["busy turn"]
    unblock.set()
    await eventually(lambda: len(prompts) == 3 and "listen-chat" not in server._active_chats)
    await assert_one_wakeup(server, manager, prompts)
    assert prompts[0] == "busy turn"
    assert prompts[1].startswith('<runtime_context kind="task_notification"')
    assert prompts[2] == "queued user message"


async def test_notification_waits_for_runtime_hold_to_be_released(wakeup_runtime):
    server, manager, agent, release, prompts, *_ = wakeup_runtime
    manager.hold_new_turns(reason="auth")
    await finish_task(agent, release)
    await manager._poll_background_counts()
    assert prompts == []
    assert await server.prompt_queue_store.list("listen-chat") == []
    assert manager.task_listener.has_listeners("listen-chat")
    await manager.resume(reason="auth")
    await manager._poll_background_counts()
    await assert_one_wakeup(server, manager, prompts)


async def test_admitted_notification_resumes_if_runtime_is_held_before_turn_finishes(
    wakeup_runtime,
):
    server, manager, agent, release, prompts, entered, unblock = wakeup_runtime
    await server._submit_prompt(
        "test-client", PromptMessage(chat_id="listen-chat", prompt="busy turn")
    )
    await asyncio.wait_for(entered.wait(), 15)
    await finish_task(agent, release)
    await manager._poll_background_counts()
    assert await server.prompt_queue_store.list("listen-chat") == []
    assert len(await manager.steering_queue.list("listen-chat")) == 1
    manager.hold_new_turns(reason="auth")
    manager.hold_new_turns(reason="manual")
    unblock.set()
    await eventually(lambda: "listen-chat" not in server._active_chats)
    assert prompts == ["busy turn"]
    await manager.resume(reason="auth")
    assert manager.holding_new_turns
    assert prompts == ["busy turn"]
    await manager.resume(reason="manual")
    async with asyncio.timeout(2):
        await assert_one_wakeup(server, manager, prompts)


@pytest.mark.parametrize("pause", ["queue-full", "stream-error"])
async def test_listener_retries_when_queue_admission_is_unavailable(wakeup_runtime, pause):
    server, manager, agent, release, prompts, *_ = wakeup_runtime
    if pause == "queue-full":
        server.prompt_queue_limit = 0
    else:
        state = await server.stream_store.load("listen-chat")
        state.status = StreamStatus.error
        await server.stream_store.save(state)
    await finish_task(agent, release)
    await manager._poll_background_counts()
    if pause == "queue-full":
        await assert_one_wakeup(server, manager, prompts)
        return
    assert manager.task_listener.has_listeners("listen-chat")
    assert prompts == []
    if pause == "queue-full":
        server.prompt_queue_limit = 20
    else:
        state.status = StreamStatus.done
        await server.stream_store.save(state)
    await manager._poll_background_counts()
    await assert_one_wakeup(server, manager, prompts)


async def test_closed_chat_discards_subscription_without_waking(wakeup_runtime):
    server, manager, agent, release, prompts, *_ = wakeup_runtime
    await agent.close()
    await manager._poll_background_counts()
    assert prompts == []
    assert not manager.task_listener.has_listeners("listen-chat")
    assert await server.prompt_queue_store.list("listen-chat") == []


async def test_retry_after_queue_write_succeeds_but_publication_fails(wakeup_runtime, monkeypatch):
    server, manager, agent, release, prompts, *_ = wakeup_runtime
    publish = server._emit_steering_queue_updated
    attempts = 0

    async def unavailable_once(chat_id):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise OSError("temporary Socket.IO publication failure")
        await publish(chat_id)

    monkeypatch.setattr(server, "_emit_steering_queue_updated", unavailable_once)
    await finish_task(agent, release)
    await manager._poll_background_counts()
    assert manager.task_listener.has_listeners("listen-chat")
    queued = await manager.steering_queue.list("listen-chat")
    assert len(queued) == 1
    await manager._poll_background_counts()
    async with asyncio.timeout(2):
        await assert_one_wakeup(server, manager, prompts)


async def test_a_watched_shell_lost_to_a_runtime_crash_is_shown_and_reported_once(wakeup_runtime):
    from local_runtime.persistence.sql.background_task_store import SqliteBackgroundTaskStore

    server, manager, agent, release, prompts, *_ = wakeup_runtime
    await manager._poll_background_counts()
    pid = agent.background_task_snapshots()[0]["pid"]
    # Crash: the next process inherits the database, not this one's listeners.
    manager.task_listener.clear()
    manager.background_task_store = SqliteBackgroundTaskStore(
        manager.background_task_store._sf, boot_id="next-process",
    )
    await manager.recover_background_tasks()
    [shown] = manager.background_task_state_for_chat("listen-chat")["interrupted_tasks"]
    assert (shown["task_id"], shown["kind"], shown["tool_call_id"]) == ("bg_1", "shell", "listen-0")
    # The shell outlives the crash: named by pid, never stopped.
    assert shown["reason"] == "crash" and shown["still_running"] and shown["pid"] == pid
    await server.recover_idle_steering()
    await eventually(lambda: prompts and "listen-chat" not in server._active_chats)
    [prompt] = prompts
    assert 'id="bg_1" event="lost" status="interrupted"' in prompt
    assert f"<pid>{pid}</pid>" in prompt
    assert await manager.steering_queue.list("listen-chat") == []
    assert agent.background_task_snapshots()[0]["running"], "reporting never kills the process"
    # A further restart shows the work again but does not wake the agent.
    manager.background_task_store = SqliteBackgroundTaskStore(
        manager.background_task_store._sf, boot_id="third-process",
    )
    await manager.recover_background_tasks()
    assert len(manager.interrupted_tasks_for_chat("listen-chat")) == 1
    assert await manager.steering_queue.list("listen-chat") == []
    release.touch()


async def test_a_closed_chats_reaped_shell_is_not_reported_after_a_restart(wakeup_runtime):
    from local_runtime.persistence.sql.background_task_store import SqliteBackgroundTaskStore

    server, manager, agent, release, prompts, *_ = wakeup_runtime
    await manager._poll_background_counts()
    await manager.close_chat("listen-chat")
    await manager._poll_background_counts()
    sf = manager.background_task_store._sf
    assert await SqliteBackgroundTaskStore(sf, boot_id="next-process").reconcile() == []


async def test_a_clean_shutdown_records_running_work_as_interrupted(wakeup_runtime):
    from local_runtime.persistence.sql.background_task_store import SqliteBackgroundTaskStore

    server, manager, agent, release, prompts, *_ = wakeup_runtime
    await manager._poll_background_counts()
    sf = manager.background_task_store._sf
    await manager.close_all()
    rows = await SqliteBackgroundTaskStore(sf, boot_id="next-process").reconcile()
    assert [(row.task_id, row.reason, row.still_running) for row in rows] == [("bg_1", "shutdown", False)]


@pytest.fixture
async def subagent_wakeup_runtime(admission_manager, seeded, tmp_path, monkeypatch, request):  # noqa: F811
    import re
    from unittest.mock import AsyncMock

    from local_runtime.harness.capabilities.subagent import foreground
    from local_runtime.llm.schemas import LlmModelConfig
    from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
    from pydantic_ai.models.function import FunctionModel

    manager = admission_manager
    server = RuntimeSocketIOServer(
        prompt_queue_store=SqlitePromptQueueStore(seeded.session_factory)
    )
    server.manager = manager
    manager.task_listener = BackgroundTaskListener(server.submit_task_wakeup)
    manager._emit_stream_event = server.emit_to_chat
    # Each child outlives its task call, as a long delegation does.
    monkeypatch.setattr(foreground, "SUBAGENT_FOREGROUND_TIMEOUT_SECONDS", 0.2)
    await _seed_chats(seeded, tmp_path, ["child-chat"], ["child-workspace"])
    releases = {name: asyncio.Event() for name in ("child-A", "child-B")}
    child_started = {name: asyncio.Event() for name in releases}
    prompts = []
    calls = 0
    observed_notifications = set()
    variant = getattr(request, "param", None)
    if variant == "approval":
        from local_runtime.persistence.sql.models import ChatModel

        # This scenario requires an approval even when the developer has a
        # global rule allowing the test runner's Python executable.
        permissions = tmp_path / "child-workspace" / ".cairnly" / "permissions.json"
        permissions.parent.mkdir()
        permissions.write_text(json.dumps({
            "rules": [{"tool": "execute", "pattern": "*", "action": "ask"}],
        }))
        async with seeded.session_factory() as session:
            chat = await session.get(ChatModel, "child-chat")
            chat.metadata_ = {"composer_preferences": {"mode": "edit", "llm_id": "test-model"}}
            await session.commit()

    async def respond(messages, info):
        nonlocal calls
        prompt = _latest_prompt(messages)
        for name, release in releases.items():
            if name in prompt and not prompt.startswith(
                '<runtime_context kind="task_notification"'
            ):
                assert {"run_in_background", "task_listen", "task_listeners"}.isdisjoint(
                    tool.name for tool in info.function_tools
                )
                child_started[name].set()
                yield "Working. "
                await release.wait()
                yield f"result for {name}"
                return
        step = calls
        calls += 1
        if step < 2:
            yield {
                0: DeltaToolCall(
                    name="subagent",
                    json_args=json.dumps(
                        {
                            "description": "child-A" if step == 0 else "child-B",
                            "prompt": "child-A" if step == 0 else "child-B",
                            "subagent_type": "general-purpose",
                        }
                    ),
                    tool_call_id=f"child-{step}",
                )
            }
        elif step == 2:
            ids = [
                re.search(r"Subagent (\w+) continues in the background", str(part.content)).group(1)
                for message in messages
                for part in message.parts
                if isinstance(part, ToolReturnPart) and part.tool_name == "subagent"
            ]
            assert len(ids) == 2
            yield {
                0: DeltaToolCall(
                    name="task_listen",
                    json_args=json.dumps({"task_ids": ids}),
                    tool_call_id="listen-both",
                )
            }
        elif step == 3:
            yield "Both tasks are being watched."
        else:
            updates = new_notifications(messages, observed_notifications)
            prompts.extend(updates)
            if variant == "questions" and notification_payload(prompt)["event"] == "question":
                if updates:
                    yield {
                        0: DeltaToolCall(
                            name="answer_subagent",
                            json_args=json.dumps(
                                {
                                    "task_id": notification_payload(prompt)["task_id"],
                                    "answer": "Yes, continue.",
                                }
                            ),
                            tool_call_id=f"answer-{step}",
                        )
                    }
                    return
                yield "Answered the child question."
                return
            yield "Processed the supplied task result."

    _use_model(manager, monkeypatch, respond)

    async def child_response(messages, info):
        prompt = _latest_prompt(messages)
        name = next(name for name in releases if name in prompt)
        assert {"run_in_background", "task_listen", "task_listeners"}.isdisjoint(
            tool.name for tool in info.function_tools
        )
        child_started[name].set()
        await releases[name].wait()
        if name == "child-B" and variant == "failure":
            raise RuntimeError("controlled child failure")
        if name == "child-B" and variant == "questions":
            answers = [
                part.content
                for message in messages
                for part in message.parts
                if isinstance(part, ToolReturnPart) and part.tool_name == "ask_parent"
            ]
            if len(answers) < 2:
                return ModelResponse(
                    parts=[
                        ToolCallPart(
                            "ask_parent",
                            {"question": "Continue child-B?"},
                            tool_call_id=f"question-{len(answers)}",
                        )
                    ]
                )
            return ModelResponse(parts=[TextPart(f"Answers: {answers}; result for {name}")])
        if name == "child-A":
            returned = [
                part
                for message in messages
                for part in message.parts
                if isinstance(part, ToolReturnPart) and part.tool_name == "execute"
            ]
            if not returned:
                args = [
                    sys.executable,
                    "-c",
                    "from pathlib import Path; Path('child-proof.txt').write_text('ran'); print('child tool completed')",
                ]
                command = subprocess.list2cmdline(args) if os.name == "nt" else shlex.join(args)
                return ModelResponse(
                    parts=[ToolCallPart("execute", {"command": command}, tool_call_id="child-exec")]
                )
            assert "child tool completed" in str(returned[0].content)
        return ModelResponse(parts=[TextPart(f"result for {name}")])

    monkeypatch.setattr(
        manager.llm_registry,
        "build_model_with_config",
        AsyncMock(
            return_value=(
                FunctionModel(function=child_response, stream_function=respond),
                LlmModelConfig(llm_id="test-model", model_name="test-model"),
            )
        ),
    )
    try:
        ack = await server._submit_prompt(
            "test-client", PromptMessage(chat_id="child-chat", prompt="Delegate two tasks")
        )
        assert ack.accepted
        await eventually(lambda: calls == 4 and "child-chat" not in server._active_chats)
        await asyncio.wait_for(
            asyncio.gather(*(event.wait() for event in child_started.values())), 5
        )
        agent = manager.chat_agents.get("child-chat")
        assert agent is not None
        assert len(manager.task_listener.list_active("child-chat")) == 2
        yield server, manager, agent, releases, prompts
    finally:
        for release in releases.values():
            release.set()
        await server.close()


async def test_async_subagents_wake_independently_across_parent_turns(subagent_wakeup_runtime):
    server, manager, agent, releases, prompts = subagent_wakeup_runtime
    await agent.suspend()
    assert agent.state == ChatAgentState.IDLE
    for index, name in enumerate(releases):
        handle = next(
            handle
            for handle in agent.task_managers()[0].handles.values()
            if handle.description == name
        )
        releases[name].set()
        await eventually(lambda handle=handle: handle.completed_at is not None)
        assert handle.status == "completed", handle.error
        snapshot = next(item for item in agent.notification_task_snapshots() if item["task_id"] == handle.task_id)
        assert snapshot["activity"]["taskId"] == handle.task_id
        assert snapshot["activity"]["output"].endswith(name)
        if name == "child-A":
            calls = snapshot["activity"]["toolCalls"]
            assert len(calls) == 1 and calls[0]["name"] == "execute"
            assert calls[0]["state"] == "completed"
            assert "child tool completed" in calls[0]["result"]
        await manager._poll_background_counts()
        await eventually(
            lambda index=index: len(prompts) == index + 1
            and "child-chat" not in server._active_chats
        )
        payload = notification_payload(prompts[-1])
        assert payload["kind"] == "subagent"
        assert payload["status"] == "completed"
        assert payload["result"].endswith(name)
        assert payload.get("shell_id") is None
        records = load_for_ui(await manager.message_store.read_ui_history(
            workspace_id="child-workspace", chat_id="child-chat",
        ), chat_id="child-chat")
        markers = [record for record in records if record.get("metadata", {}).get("runtime_event", {}).get("kind") == "steering_wakeup"]
        causes = markers[-1]["metadata"]["runtime_event"].get("tasks") or []
        assert len(causes) == 1
        assert causes[0]["task_id"] == handle.task_id
        assert causes[0]["kind"] == "subagent"
        assert causes[0]["label"] == name
        assert len(manager.task_listener.list_active("child-chat")) == 1 - index
    await manager._poll_background_counts()
    assert len(prompts) == 2
    from pathlib import Path

    assert (Path(agent._backend.root_dir) / "child-proof.txt").read_text() == "ran"


@pytest.mark.parametrize("subagent_wakeup_runtime", ["approval"], indirect=True)
async def test_detached_child_command_approval_reaches_user_after_parent_finishes(subagent_wakeup_runtime):
    from pathlib import Path

    from local_runtime.schemas.elicitation import ElicitationResponse
    from cairnly_sdk.mcp.elicitation import _GLOBAL_HANDLERS

    server, manager, agent, releases, prompts = subagent_wakeup_runtime
    requests = asyncio.Queue()
    original_emit = manager._emit_stream_event

    async def capture(chat_id, event_type, payload):
        # The request belongs to no turn, so it must never enter a turn stream,
        # where a later turn's session would adopt it as its own interaction.
        assert event_type != "elicitation_request"
        if event_type == "background_tasks":
            for item in payload["task_elicitations"]:
                requests.put_nowait(item)
        await original_emit(chat_id, event_type, payload)

    manager._emit_stream_event = capture
    handle = next(handle for handle in agent.task_managers()[0].handles.values() if handle.description == "child-A")
    releases["child-A"].set()
    request = await asyncio.wait_for(requests.get(), 5)
    assert request["server_alias"] == "subagents"
    assert request["requested_schema"]["x-cairnly-subagent-approval"]["tool_name"] == "execute"
    assert not (Path(agent._backend.root_dir) / "child-proof.txt").exists()
    pending = next(item for item in manager.subagent_tasks_for_chat("child-chat") if item["task_id"] == handle.task_id)
    assert pending["pending_elicitation"]["elicitation_id"] == request["elicitation_id"]
    _GLOBAL_HANDLERS[request["elicitation_id"]].resolve(request["elicitation_id"], ElicitationResponse(
        elicitation_id=request["elicitation_id"], action="accept", content={"approved": True},
    ))
    await eventually(lambda: handle.completed_at is not None)
    assert handle.status == "completed", handle.error
    assert (Path(agent._backend.root_dir) / "child-proof.txt").read_text() == "ran"
    assert next(item for item in manager.subagent_tasks_for_chat("child-chat") if item["task_id"] == handle.task_id)["pending_elicitation"] is None


async def test_async_subagent_cancellation_wakes_without_disarming_other_tasks(
    subagent_wakeup_runtime,
):
    server, manager, agent, releases, prompts = subagent_wakeup_runtime
    task_manager = agent.task_managers()[0]
    task_id = next(
        task_id
        for task_id, handle in task_manager.handles.items()
        if handle.description == "child-B"
    )
    await task_manager.hard_cancel(task_id)
    await manager._poll_background_counts()
    await eventually(lambda: len(prompts) == 1 and "child-chat" not in server._active_chats)
    payload = notification_payload(prompts[0])
    assert payload["task_id"] == task_id
    assert payload["status"] == "cancelled"
    assert len(manager.task_listener.list_active("child-chat")) == 1


@pytest.mark.parametrize("subagent_wakeup_runtime", ["questions"], indirect=True)
async def test_async_child_questions_wake_the_parent_which_answers_each(
    subagent_wakeup_runtime,
):
    server, manager, agent, releases, prompts = subagent_wakeup_runtime
    task_manager = agent.task_managers()[0]
    child = next(
        handle for handle in task_manager.handles.values() if handle.description == "child-B"
    )
    releases["child-B"].set()
    # Each question wakes the parent, which replies with answer_subagent; the
    # child asks the same question again, which is a new question.
    async with asyncio.timeout(15):
        while not (len(prompts) == 3 and "child-chat" not in server._active_chats):
            await manager._poll_background_counts()
            await asyncio.sleep(0.05)
    assert child.completed_at is not None
    payloads = [notification_payload(prompt) for prompt in prompts]
    assert [payload["event"] for payload in payloads] == ["question", "question", "exit"]
    assert payloads[0]["question"] == "Continue child-B?"
    assert child.status == "completed", child.error
    assert child.result.count("Yes, continue.") == 2
    assert "Yes, continue." in payloads[-1]["result"]
    assert len(manager.task_listener.list_active("child-chat")) == 1
    assert (
        next(
            handle for handle in task_manager.handles.values() if handle.description == "child-A"
        ).status
        == "running"
    )


@pytest.mark.parametrize("subagent_wakeup_runtime", ["failure"], indirect=True)
async def test_failed_async_child_wakes_with_error_and_keeps_other_child_armed(
    subagent_wakeup_runtime,
):
    server, manager, agent, releases, prompts = subagent_wakeup_runtime
    child = next(
        handle
        for handle in agent.task_managers()[0].handles.values()
        if handle.description == "child-B"
    )
    releases["child-B"].set()
    await eventually(lambda: child.completed_at is not None)
    await manager._poll_background_counts()
    await eventually(lambda: len(prompts) == 1 and "child-chat" not in server._active_chats)
    payload = notification_payload(prompts[0])
    assert payload["status"] == "failed"
    assert "controlled child failure" in payload["error"]
    assert len(manager.task_listener.list_active("child-chat")) == 1


async def test_closing_chat_cancels_and_joins_async_subagents(subagent_wakeup_runtime):
    server, manager, agent, releases, prompts = subagent_wakeup_runtime
    tasks = list(agent.task_managers()[0].tasks.values())
    assert len(tasks) == 2
    await agent.close()
    assert all(task.done() for task in tasks)
    await manager._poll_background_counts()
    assert prompts == []
    assert not manager.task_listener.has_listeners("child-chat")


async def test_failed_settings_rebuild_preserves_children_until_configuration_recovers(
    subagent_wakeup_runtime, monkeypatch,
):
    from unittest.mock import AsyncMock

    server, manager, agent, releases, prompts = subagent_wakeup_runtime
    tasks = list(agent.task_managers()[0].tasks.values())
    backend, build = agent._backend, agent._runtime_builder.build
    manager.hold_new_turns(reason="failed-rebuild-test")
    monkeypatch.setattr(
        agent._runtime_builder, "build", AsyncMock(side_effect=RuntimeError("build failed"))
    )
    agent._invalidated = True
    with pytest.raises(RuntimeError, match="build failed"):
        await agent._ensure_built()
    assert all(not task.done() for task in tasks)
    assert agent._backend is backend
    assert len(manager.task_listener.list_active("child-chat")) == 2
    monkeypatch.setattr(agent._runtime_builder, "build", build)
    await agent._ensure_built()
    await manager.resume(reason="failed-rebuild-test")
    for release in releases.values():
        release.set()
    await asyncio.gather(*tasks)
    await manager._poll_background_counts()
    await eventually(lambda: len(prompts) == 2 and "child-chat" not in server._active_chats)
    assert all(notification_payload(prompt)["status"] == "completed" for prompt in prompts)


async def test_capability_rebuild_keeps_running_children_and_their_notifications(
    subagent_wakeup_runtime,
):
    server, manager, agent, releases, prompts = subagent_wakeup_runtime
    tasks = list(agent.task_managers()[0].tasks.values())
    backend = agent._backend
    manager.hold_new_turns(reason="rebuild-test")
    agent._invalidated = True
    await agent._ensure_built()
    assert all(not task.done() for task in tasks)
    assert agent._backend is backend
    assert len(manager.task_listener.list_active("child-chat")) == 2
    assert prompts == []
    await manager.resume(reason="rebuild-test")
    for release in releases.values():
        release.set()
    await asyncio.gather(*tasks)
    await manager._poll_background_counts()
    await eventually(lambda: len(prompts) == 2 and "child-chat" not in server._active_chats)
    assert all(notification_payload(prompt)["status"] == "completed" for prompt in prompts)
    assert not manager.task_listener.has_listeners("child-chat")
    registry = agent.task_managers()[0]
    assert all(registry.get_handle(task_id).result for task_id in registry.handles)
