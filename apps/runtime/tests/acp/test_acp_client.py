"""Exercise the public Cairnly ACP client through the SDK and real stdio processes."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path

import psutil
import pytest
from acp.schema import (
    ClientCapabilities,
    FileSystemCapabilities,
    ReadTextFileResponse,
    RequestPermissionResponse,
    SessionNotification,
)

AGENT = Path(__file__).parent / "fixtures" / "sdk_agent.py"


def client_api():
    try:
        from local_runtime.acp import AcpClient, AcpHarnessConfig
    except ImportError:
        pytest.fail("The standalone runtime ACP client has not been implemented")
    return AcpClient, AcpHarnessConfig


def configuration(*args: str, **kwargs):
    _, config_type = client_api()
    return config_type(
        name="sdk-agent",
        command=sys.executable,
        args=(str(AGENT), "--no-commands", *args),
        **kwargs,
    )


@pytest.mark.asyncio
async def test_streams_ordered_updates_and_reuses_a_session(tmp_path: Path) -> None:
    client_type, _ = client_api()
    updates: list[SessionNotification] = []

    async def receive(update):
        # A slow sink must not reorder later notifications or outlive prompt completion.
        if update.update.content.text == "Echo: ":
            await asyncio.sleep(0.01)
        updates.append(update)

    async with client_type(configuration(), on_update=receive) as client:
        assert client.initialize_result.agent_info.name == "sdk-test-agent"
        session = await client.new_session(tmp_path)
        assert (await client.prompt(session.session_id, "hello")).stop_reason == "end_turn"
        assert (await client.prompt(session.session_id, "again")).stop_reason == "end_turn"

    assert [notice.update.content.text for notice in updates] == [
        "Echo: ",
        "hello",
        "Echo: ",
        "again",
    ]
    assert {notice.session_id for notice in updates} == {session.session_id}


@pytest.mark.asyncio
async def test_denies_permissions_without_an_explicit_handler(tmp_path: Path) -> None:
    client_type, _ = client_api()
    texts = []

    async def receive(update):
        texts.append(update.update.content.text)

    async with client_type(configuration(), on_update=receive) as client:
        session = await client.new_session(tmp_path)
        await client.prompt(session.session_id, "permission")
    assert json.loads(texts[0]) == {"outcome": {"outcome": "cancelled"}}


@pytest.mark.asyncio
async def test_returns_the_agents_opaque_permission_option(tmp_path: Path) -> None:
    client_type, _ = client_api()
    texts = []

    async def receive(update):
        texts.append(update.update.content.text)

    async def approve(request):
        assert request.tool_call.tool_call_id == "edit-1"
        selected = next(option for option in request.options if option.kind == "allow_once")
        return RequestPermissionResponse.model_validate(
            {
                "outcome": {"outcome": "selected", "optionId": selected.option_id},
            }
        )

    async with client_type(configuration(), on_update=receive, on_permission=approve) as client:
        session = await client.new_session(tmp_path)
        await client.prompt(session.session_id, "permission")
    assert json.loads(texts[0]) == {
        "outcome": {"outcome": "selected", "optionId": "opaque-allow-42"}
    }


@pytest.mark.asyncio
async def test_concurrent_sessions_keep_their_events_and_cancellation_separate(
    tmp_path: Path,
) -> None:
    client_type, _ = client_api()
    waiting = asyncio.Event()
    updates = []

    async def receive(update):
        updates.append(update)
        if update.update.content.text == "waiting":
            waiting.set()

    async with client_type(configuration(), on_update=receive) as client:
        first, second = await asyncio.gather(
            client.new_session(tmp_path), client.new_session(tmp_path)
        )
        task = asyncio.create_task(client.prompt(first.session_id, "wait"))
        await asyncio.wait_for(waiting.wait(), 3)
        assert (await client.prompt(second.session_id, "other")).stop_reason == "end_turn"
        assert await client.cancel(first.session_id) is True
        assert (await task).stop_reason == "cancelled"
        assert await client.cancel(second.session_id) is False
    assert [(notice.session_id, notice.update.content.text) for notice in updates] == [
        (first.session_id, "waiting"),
        (second.session_id, "Echo: "),
        (second.session_id, "other"),
    ]


@pytest.mark.asyncio
async def test_loads_an_existing_session_and_marks_history_replay(tmp_path: Path) -> None:
    client_type, _ = client_api()
    updates = []

    async def receive(update):
        updates.append(update)

    async with client_type(configuration(), on_update=receive) as client:
        session = await client.load_session("saved-session", tmp_path)
        assert session.session_id == "saved-session"
        assert [notice.update.content.text for notice in session.replayed_updates] == [
            "replayed history"
        ]
        await client.prompt(session.session_id, "next")
    assert [notice.update.content.text for notice in updates] == ["Echo: ", "next"]


@pytest.mark.asyncio
async def test_passes_explicit_environment_without_inheriting_unrelated_secrets(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    client_type, _ = client_api()
    monkeypatch.setenv("UNRELATED_SECRET", "must-not-be-inherited")
    texts = []

    async def receive(update):
        texts.append(update.update.content.text)

    async with client_type(
        configuration(env={"ACP_TEST_VALUE": "configured"}),
        on_update=receive,
    ) as client:
        session = await client.new_session(tmp_path)
        await client.prompt(session.session_id, "environment")
    assert texts == ["configured", "absent"]


@pytest.mark.asyncio
async def test_rejects_an_unsupported_protocol_and_reaps_the_process() -> None:
    client_type, _ = client_api()
    with pytest.raises(RuntimeError, match="protocol"):
        async with client_type(configuration("--protocol-version", "99")):
            pytest.fail("An unsupported protocol must never become ready")


@pytest.mark.asyncio
async def test_bounds_initialization_time() -> None:
    client_type, _ = client_api()
    async with asyncio.timeout(3):
        with pytest.raises(TimeoutError):
            async with client_type(configuration("--initialize-delay", "30", request_timeout=0.1)):
                pytest.fail("Timed-out initialization must never become ready")


@pytest.mark.asyncio
async def test_process_exit_fails_an_active_prompt_without_hanging(tmp_path: Path) -> None:
    client_type, _ = client_api()
    async with client_type(configuration()) as client:
        session = await client.new_session(tmp_path)
        async with asyncio.timeout(3):
            with pytest.raises(ConnectionError):
                await client.prompt(session.session_id, "exit")


@pytest.mark.asyncio
async def test_a_failed_update_sink_fails_the_prompt_instead_of_silently_losing_output(
    tmp_path: Path,
) -> None:
    client_type, _ = client_api()

    async def receive(update):
        raise RuntimeError("render sink unavailable")

    async with client_type(configuration(), on_update=receive) as client:
        session = await client.new_session(tmp_path)
        with pytest.raises(RuntimeError, match="update callback"):
            await client.prompt(session.session_id, "hello")


@pytest.mark.asyncio
async def test_a_failing_permission_handler_denies_execution_and_reports_the_failure(
    tmp_path: Path,
) -> None:
    client_type, _ = client_api()
    texts = []

    async def receive(update):
        texts.append(update.update.content.text)

    async def approve(request):
        raise RuntimeError("approval service unavailable")

    async with client_type(configuration(), on_update=receive, on_permission=approve) as client:
        session = await client.new_session(tmp_path)
        with pytest.raises(RuntimeError, match="permission callback"):
            await client.prompt(session.session_id, "permission")
    assert json.loads(texts[0]) == {"outcome": {"outcome": "cancelled"}}


@pytest.mark.asyncio
async def test_rejects_a_permission_choice_the_agent_did_not_offer(tmp_path: Path) -> None:
    client_type, _ = client_api()
    texts = []

    async def receive(update):
        texts.append(update.update.content.text)

    async def approve(request):
        return RequestPermissionResponse.model_validate(
            {
                "outcome": {"outcome": "selected", "optionId": "invented"},
            }
        )

    async with client_type(configuration(), on_update=receive, on_permission=approve) as client:
        session = await client.new_session(tmp_path)
        await client.prompt(session.session_id, "permission")
    assert json.loads(texts[0]) == {"outcome": {"outcome": "cancelled"}}


@pytest.mark.asyncio
async def test_forces_cleanup_when_the_harness_ignores_cancellation(tmp_path: Path) -> None:
    client_type, _ = client_api()
    waiting = asyncio.Event()

    async def receive(update):
        waiting.set()

    async with client_type(configuration(cancel_timeout=0.1), on_update=receive) as client:
        session = await client.new_session(tmp_path)
        task = asyncio.create_task(client.prompt(session.session_id, "ignore-cancel"))
        try:
            await asyncio.wait_for(waiting.wait(), 3)
            with pytest.raises(TimeoutError, match="process was stopped"):
                await client.cancel(session.session_id)
            with pytest.raises(ConnectionError):
                await task
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_close_reaps_the_harness_and_its_running_children(tmp_path: Path) -> None:
    client_type, _ = client_api()
    texts = []

    async def receive(update):
        texts.append(update.update.content.text)

    async with client_type(configuration(), on_update=receive) as client:
        session = await client.new_session(tmp_path)
        await client.prompt(session.session_id, "pid")
        await client.prompt(session.session_id, "child-pid")
        root_pid, child_pid = map(int, texts)
        assert psutil.pid_exists(root_pid) and psutil.pid_exists(child_pid)
    assert not psutil.pid_exists(root_pid)
    child = psutil.Process(child_pid) if psutil.pid_exists(child_pid) else None
    assert child is None or child.status() == psutil.STATUS_ZOMBIE
    await client.close()


@pytest.mark.asyncio
async def test_a_cancelled_caller_cancels_the_agent_turn_before_reusing_the_session(
    tmp_path: Path,
) -> None:
    client_type, _ = client_api()
    waiting = asyncio.Event()

    async def receive(update):
        waiting.set()

    async with client_type(configuration(), on_update=receive) as client:
        session = await client.new_session(tmp_path)
        task = asyncio.create_task(client.prompt(session.session_id, "wait"))
        await asyncio.wait_for(waiting.wait(), 3)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert (await client.prompt(session.session_id, "after stop")).stop_reason == "end_turn"


@pytest.mark.asyncio
async def test_rejects_a_file_as_the_session_working_directory(tmp_path: Path) -> None:
    client_type, _ = client_api()
    file = tmp_path / "file.txt"
    file.touch()
    async with client_type(configuration()) as client:
        with pytest.raises(ValueError, match="directory"):
            await client.new_session(file)


@pytest.mark.asyncio
async def test_cancel_resolves_a_permission_wait_and_releases_its_handler(tmp_path: Path) -> None:
    client_type, _ = client_api()
    asked = asyncio.Event()
    released = asyncio.Event()

    async def approve(request):
        asked.set()
        try:
            await asyncio.Event().wait()
        finally:
            released.set()

    async with client_type(configuration(cancel_timeout=0.2), on_permission=approve) as client:
        session = await client.new_session(tmp_path)
        task = asyncio.create_task(client.prompt(session.session_id, "permission"))
        try:
            await asyncio.wait_for(asked.wait(), 3)
            assert await client.cancel(session.session_id) is True
            assert (await task).stop_reason == "cancelled"
            assert released.is_set()
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_a_client_cannot_be_reentered_and_leak_its_original_process(tmp_path: Path) -> None:
    client_type, _ = client_api()
    texts = []

    async def receive(update):
        texts.append(update.update.content.text)

    client = client_type(configuration(), on_update=receive)
    try:
        async with client:
            session = await client.new_session(tmp_path)
            await client.prompt(session.session_id, "pid")
            with pytest.raises(RuntimeError, match="already"):
                await client.__aenter__()
    finally:
        # Reap the known fixture if the regression under test leaked it.
        if texts and psutil.pid_exists(int(texts[0])):
            process = psutil.Process(int(texts[0]))
            process.kill()


@pytest.mark.asyncio
async def test_prompt_timeout_cancels_before_the_session_is_reused(tmp_path: Path) -> None:
    client_type, _ = client_api()
    async with client_type(configuration()) as client:
        session = await client.new_session(tmp_path)
        with pytest.raises(TimeoutError):
            await client.prompt(session.session_id, "wait", timeout=0.1)
        assert (await client.prompt(session.session_id, "next")).stop_reason == "end_turn"


@pytest.mark.asyncio
async def test_host_callbacks_can_be_injected_without_provider_specific_code(
    tmp_path: Path,
) -> None:
    client_type, _ = client_api()
    (tmp_path / "input.txt").write_text("Host supplied content", encoding="utf-8")
    updates = []

    class Host:
        async def read_text_file(self, session_id, path, line=None, limit=None, **kwargs):
            assert path == "input.txt" and line == 1 and limit == 10
            return ReadTextFileResponse(content=(tmp_path / path).read_text(encoding="utf-8"))

    async def receive(notice):
        updates.append(notice)

    async with client_type(
        configuration(env={"ACP_TEST_HOST_CALLBACKS": "1"}),
        on_update=receive,
        host=Host(),
        client_capabilities=ClientCapabilities(fs=FileSystemCapabilities(read_text_file=True)),
    ) as client:
        session = await client.new_session(tmp_path)
        await client.prompt(session.session_id, "read")
    assert updates[0].update.content.text == "Host supplied content"


@pytest.mark.asyncio
async def test_unadvertised_host_methods_cannot_be_called(tmp_path: Path) -> None:
    client_type, _ = client_api()
    marker = tmp_path / "called.txt"
    updates = []

    class Host:
        async def read_text_file(self, **kwargs):
            marker.touch()
            return ReadTextFileResponse(content="should be inaccessible")

    async def receive(notice):
        updates.append(notice)

    async with client_type(configuration(), on_update=receive, host=Host()) as client:
        session = await client.new_session(tmp_path)
        await client.prompt(session.session_id, "read")
    assert updates[0].update.content.text == "client error: -32601"
    assert not marker.exists()


def test_advertised_callbacks_must_exist_before_an_agent_is_launched() -> None:
    client_type, _ = client_api()
    with pytest.raises(ValueError, match="read_text_file"):
        client_type(
            configuration(),
            client_capabilities=ClientCapabilities(fs=FileSystemCapabilities(read_text_file=True)),
        )
