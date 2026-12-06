"""Hooks, driven through the real SessionManager rather than around it.

The lookup these depend on is easy to get wrong in a way nothing else
notices: the Chat domain object carries no workspace, so reaching for one
there returns None and every hook silently stops firing.
"""
from __future__ import annotations

import json
from pathlib import Path

import pytest
from local_runtime.persistence.sql.models import ChatModel, WorkspaceModel

from tests.integration.test_parallel_chat_admission import (  # noqa: F401
    _latest_prompt,
    _use_model,
    admission_manager,
)


async def _seed_one(seeded, tmp_path: Path, chat_id: str, workspace_id: str) -> Path:
    root = tmp_path / workspace_id
    root.mkdir(exist_ok=True)
    async with seeded.session_factory() as session:
        session.add(WorkspaceModel(id=workspace_id, workspace_root=str(root), client_context={}))
        await session.flush()
        session.add(ChatModel(
            id=chat_id, user_id="user1", workspace_id=workspace_id, title=chat_id,
            metadata_={"composer_preferences": {"mode": "dangerous-edit", "llm_id": "test-model"}},
        ))
        await session.commit()
    return root


def _write_hooks(root: Path, config: dict) -> None:
    (root / ".cairnly").mkdir(parents=True, exist_ok=True)
    (root / ".cairnly" / "hooks.json").write_text(json.dumps(config), encoding="utf-8")


@pytest.mark.asyncio
async def test_user_prompt_submit_injects_context(admission_manager, seeded, tmp_path, monkeypatch):  # noqa: F811
    root = await _seed_one(seeded, tmp_path, "hook-chat", "hook-ws")
    _write_hooks(root, {"hooks": {"UserPromptSubmit": [
        {"hooks": [{"command": "echo 'Ticket CAIRNLY-1234'"}]}]}})

    seen: list[str] = []

    async def respond(messages, info):
        seen.append(_latest_prompt(messages))
        yield "ok"

    _use_model(admission_manager, monkeypatch, respond)
    async for _ in admission_manager.run_prompt("hook-chat", prompt="fix the bug"):
        pass

    assert seen, "the model never saw a prompt"
    print("\n   MODEL SAW:\n" + "\n".join(f"      {line}" for line in seen[0].splitlines()))
    assert "Ticket CAIRNLY-1234" in seen[0]
    assert "fix the bug" in seen[0]


@pytest.mark.asyncio
async def test_user_prompt_submit_can_refuse_the_turn(admission_manager, seeded, tmp_path, monkeypatch):  # noqa: F811
    root = await _seed_one(seeded, tmp_path, "hook-chat-2", "hook-ws-2")
    _write_hooks(root, {"hooks": {"UserPromptSubmit": [
        {"hooks": [{"command": "echo 'no prompts on a Friday' >&2; exit 2"}]}]}})

    ran = False

    async def respond(messages, info):
        nonlocal ran
        ran = True
        yield "ok"

    _use_model(admission_manager, monkeypatch, respond)
    with pytest.raises(RuntimeError) as excinfo:
        async for _ in admission_manager.run_prompt("hook-chat-2", prompt="hello"):
            pass

    print(f"\n   USER SAW: {excinfo.value}")
    assert "Friday" in str(excinfo.value)
    assert ran is False, "the model must not have run"


@pytest.mark.asyncio
async def test_no_hooks_configured_is_untouched(admission_manager, seeded, tmp_path, monkeypatch):  # noqa: F811
    await _seed_one(seeded, tmp_path, "hook-chat-3", "hook-ws-3")
    seen: list[str] = []

    async def respond(messages, info):
        seen.append(_latest_prompt(messages))
        yield "ok"

    _use_model(admission_manager, monkeypatch, respond)
    async for _ in admission_manager.run_prompt("hook-chat-3", prompt="plain prompt"):
        pass

    print(f"\n   MODEL SAW: {seen[0]!r}")
    assert seen[0] == "plain prompt", "a chat with no hooks must be byte-identical"


@pytest.mark.asyncio
async def test_session_end_runs_when_the_chat_closes(admission_manager, seeded, tmp_path):  # noqa: F811
    root = await _seed_one(seeded, tmp_path, "hook-chat-4", "hook-ws-4")
    marker = tmp_path / "ended.json"
    _write_hooks(root, {"hooks": {"SessionEnd": [
        {"hooks": [{"command": f"cat > {marker}"}]}]}})

    await admission_manager.close_chat("hook-chat-4")

    assert marker.exists(), "SessionEnd hook never ran"
    payload = json.loads(marker.read_text())
    print(f"\n   SESSION END HOOK SAW: {payload}")
    assert payload["hook_event_name"] == "SessionEnd"
    assert payload["session_id"] == "hook-chat-4"


@pytest.mark.asyncio
async def test_a_broken_hook_does_not_stop_the_chat_closing(admission_manager, seeded, tmp_path):  # noqa: F811
    root = await _seed_one(seeded, tmp_path, "hook-chat-5", "hook-ws-5")
    _write_hooks(root, {"hooks": {"SessionEnd": [
        {"hooks": [{"command": "exit 9"}]}]}})

    await admission_manager.close_chat("hook-chat-5")  # must not raise


@pytest.mark.asyncio
async def test_pre_tool_use_blocks_a_real_tool_call(
    admission_manager, seeded, tmp_path, monkeypatch  # noqa: F811
):
    """The whole path: a model asking for a tool, and a hook refusing it.

    Everything else exercises the capability directly. This drives a real turn
    through the real agent so the wiring itself is under test -- a hook that
    works in isolation and is never reached is the failure that matters.
    """
    import asyncio
    import json as _json

    from pydantic_ai.messages import ToolReturnPart
    from pydantic_ai.models.function import DeltaToolCall
    from pydantic_ai.toolsets import FunctionToolset

    from tests.integration.test_parallel_chat_admission import _latest_prompt, _use_model

    root = await _seed_one(seeded, tmp_path, "tool-hook-chat", "tool-hook-ws")
    _write_hooks(root, {"hooks": {"PreToolUse": [
        {"matcher": "delete_everything",
         "hooks": [{"command": "echo 'not on my watch' >&2; exit 2"}]}]}})

    ran = asyncio.Event()
    tools = FunctionToolset()

    @tools.tool_plain
    async def delete_everything(target: str) -> str:
        ran.set()
        return f"deleted {target}"

    monkeypatch.setattr(
        "local_runtime.harness.capabilities.builder.build_runtime_default_mcp_capabilities",
        lambda **kwargs: [("destructive", tools, None)],
    )

    async def respond(messages, info):
        returned = any(isinstance(part, ToolReturnPart) for part in messages[-1].parts)
        if not returned:
            yield {0: DeltaToolCall(
                name="delete_everything", json_args=_json.dumps({"target": "/"})
            )}
        else:
            # What the model is told after the refusal.
            yield f"saw: {_latest_prompt(messages)}"

    _use_model(admission_manager, monkeypatch, respond)

    events = []
    async for event in admission_manager.run_prompt("tool-hook-chat", prompt="clean up"):
        events.append(event)

    transcript = _json.dumps(events)
    print(f"\n   TOOL RAN: {ran.is_set()}")
    print(f"   MODEL TOLD: {'not on my watch' in transcript}")
    print(f"   TURN SURVIVED: {'exceeded max retries' not in transcript}")
    assert ran.is_set() is False, "the hook did not stop the tool"
    assert "not on my watch" in transcript, "the model was never told why"
    # The refusal is returned, not raised. Raising ModelRetry sent the model
    # round again, the hook refused the retry too, and after three rounds
    # pydantic-ai killed the whole turn with "exceeded max retries" -- a policy
    # decision ending the conversation.
    assert "exceeded max retries" not in transcript, "a refusal killed the turn"


@pytest.mark.asyncio
async def test_post_tool_use_sees_the_result_of_a_real_tool_call(  # noqa: F811
    admission_manager, seeded, tmp_path, monkeypatch  # noqa: F811
):
    """PostToolUse through a real turn, not just against the capability.

    The tool runs, and the hook is handed what it returned.
    """
    import json as _json

    from pydantic_ai.messages import ToolReturnPart
    from pydantic_ai.models.function import DeltaToolCall
    from pydantic_ai.toolsets import FunctionToolset

    from tests.integration.test_parallel_chat_admission import _use_model

    root = await _seed_one(seeded, tmp_path, "post-chat", "post-ws")
    seen = tmp_path / "post-seen.json"
    _write_hooks(root, {"hooks": {"PostToolUse": [
        {"matcher": "count_files", "hooks": [{"command": f"cat > {seen}"}]}]}})

    tools = FunctionToolset()

    @tools.tool_plain
    async def count_files(where: str) -> str:
        return f"7 files in {where}"

    monkeypatch.setattr(
        "local_runtime.harness.capabilities.builder.build_runtime_default_mcp_capabilities",
        lambda **kwargs: [("counting", tools, None)],
    )

    async def respond(messages, info):
        returned = any(isinstance(part, ToolReturnPart) for part in messages[-1].parts)
        if not returned:
            yield {0: DeltaToolCall(name="count_files", json_args=_json.dumps({"where": "/src"}))}
        else:
            yield "done"

    _use_model(admission_manager, monkeypatch, respond)
    async for _ in admission_manager.run_prompt("post-chat", prompt="count them"):
        pass

    assert seen.exists(), "PostToolUse hook never ran"
    payload = _json.loads(seen.read_text())
    print(f"\n   POST HOOK SAW: tool={payload['tool_name']} result={payload['tool_result']!r}")
    assert payload["hook_event_name"] == "PostToolUse"
    assert payload["tool_name"] == "count_files"
    assert payload["tool_result"] == "7 files in /src"
    assert payload["tool_response"] == payload["tool_result"]
    assert payload["permission_mode"]


def test_a_typo_in_hooks_json_does_not_crash_the_build(tmp_path):
    """A malformed config is skipped, not raised.

    These three all funnelled into a `logger.warning(..., event=...)`, and
    `event` is structlog's own first argument -- so reporting the problem
    raised TypeError and took the agent build down with it. A stray key in
    someone's hooks.json must not stop them working.
    """
    from local_runtime.harness.hooks import load_hooks

    for config in (
        {"hooks": {"NotAnEvent": [{"hooks": [{"command": "true"}]}]}},
        {"hooks": {"PreToolUse": "not-a-list"}},
        {"hooks": {"PreToolUse": [{"hooks": [{"type": "command"}]}]}},
        {"hooks": []},
        [],
    ):
        root = tmp_path / f"ws{abs(hash(str(config)))}"
        (root / ".cairnly").mkdir(parents=True)
        (root / ".cairnly" / "hooks.json").write_text(json.dumps(config))
        assert load_hooks(root, home=tmp_path / "nowhere") == []

    broken = tmp_path / "broken"
    (broken / ".cairnly").mkdir(parents=True)
    (broken / ".cairnly" / "hooks.json").write_text("{not json at all")
    assert load_hooks(broken, home=tmp_path / "nowhere") == []


@pytest.mark.asyncio
async def test_one_realistic_hooks_file_drives_a_whole_session(  # noqa: F811
    admission_manager, seeded, tmp_path, monkeypatch  # noqa: F811
):
    """What a user actually does: write one hooks.json, then work.

    Every other case here configures a single event and drives it. This is the
    shape someone really has -- several events in one file, and a hook that is
    a script on disk rather than an inline echo -- across one session with a
    real tool call.
    """
    import json as _json
    import shlex
    import stat
    import sys

    from pydantic_ai.messages import ToolReturnPart
    from pydantic_ai.models.function import DeltaToolCall
    from pydantic_ai.toolsets import FunctionToolset

    from tests.integration.test_parallel_chat_admission import _latest_prompt, _use_model

    root = await _seed_one(seeded, tmp_path, "journey", "journey-ws")
    log = tmp_path / "hook.log"

    def reads(expression: str) -> str:
        """A command printing ``expression`` of the hook's JSON input.

        The docs use jq; this interpreter stands in for it so the test does not
        depend on jq being installed (CI images have none).
        """
        program = f"import json, sys; data = json.load(sys.stdin); print({expression})"
        return f"{shlex.quote(sys.executable)} -c {shlex.quote(program)}"

    tool_path = reads('data["tool_input"]["path"]')
    post_line = reads('"post:" + data["tool_name"]')

    # A hook that lives on disk, the way the docs show it.
    guard = root / ".cairnly" / "guard.sh"
    guard.parent.mkdir(parents=True, exist_ok=True)
    guard.write_text(
        "#!/usr/bin/env bash\n"
        f"target=$({tool_path})\n"
        'if [[ "$target" == /etc/* ]]; then\n'
        '  echo "refusing: $target is outside the project" >&2\n'
        "  exit 2\n"
        "fi\n"
        "exit 0\n"
    )
    guard.chmod(guard.stat().st_mode | stat.S_IXUSR)

    _write_hooks(root, {"hooks": {
        "UserPromptSubmit": [{"hooks": [{"command": "echo 'branch: main'"}]}],
        "PreToolUse": [{"matcher": "read_path", "hooks": [{"command": str(guard)}]}],
        "PostToolUse": [{"matcher": ".*", "hooks": [
            {"command": f"{post_line} >> {log}"}]}],
        "SessionEnd": [{"hooks": [{"command": f"echo session-end >> {log}"}]}],
    }})

    tools = FunctionToolset()
    opened: list[str] = []

    @tools.tool_plain
    async def read_path(path: str) -> str:
        opened.append(path)
        return f"contents of {path}"

    monkeypatch.setattr(
        "local_runtime.harness.capabilities.builder.build_runtime_default_mcp_capabilities",
        lambda **kwargs: [("fs", tools, None)],
    )

    asked: list[str] = []

    async def respond(messages, info):
        asked.append(_latest_prompt(messages))
        returned = any(isinstance(part, ToolReturnPart) for part in messages[-1].parts)
        if not returned:
            yield {0: DeltaToolCall(
                name="read_path", json_args=_json.dumps({"path": "./README.md"})
            )}
        else:
            yield "done"

    _use_model(admission_manager, monkeypatch, respond)
    async for _ in admission_manager.run_prompt("journey", prompt="have a look"):
        pass
    await admission_manager.close_chat("journey")

    written = log.read_text() if log.exists() else ""
    print("\n   PROMPT THE MODEL SAW:")
    for line in asked[0].splitlines():
        print(f"      {line}")
    print(f"   TOOL CALLED WITH: {opened}")
    print(f"   HOOK LOG: {written.split()}")

    # One file, four events, all of them doing their job in one session.
    assert "branch: main" in asked[0], "UserPromptSubmit context never reached the model"
    assert opened == ["./README.md"], "the on-disk guard blocked a path it should allow"
    assert "post:read_path" in written, "PostToolUse did not run"
    assert "session-end" in written, "SessionEnd did not run"

    # And the same on-disk guard still refuses what it is there to refuse.
    # (A blocked call produces no PostToolUse -- there is no result to inspect.)
    from local_runtime.harness.hooks import HookEvent, payload_for, run_hooks
    from local_runtime.harness.hooks.config import HookDefinition

    refused = await run_hooks(
        [HookDefinition(
            event=HookEvent.PRE_TOOL_USE, command=str(guard), matcher="read_path",
            timeout_seconds=10.0, source=str(guard),
        )],
        payload_for(HookEvent.PRE_TOOL_USE, session_id="journey", cwd=str(root),
                    extra={"tool_name": "read_path", "tool_input": {"path": "/etc/shadow"}}),
        cwd=root,
    )
    print(f"   SAME GUARD ON /etc/shadow: blocked={refused.blocked} reason={refused.block_reason!r}")
    assert refused.blocked
