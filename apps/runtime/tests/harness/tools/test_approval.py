"""End-to-end approval round-trip — DeferredToolRequests → wire event → resume."""

from __future__ import annotations

import asyncio
from contextlib import suppress
from pathlib import Path

import pytest
from local_runtime.chat.stream.stream import ChatStream, TurnOutcome
from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream
from local_runtime.harness.tools import approval as _approval
from local_runtime.harness.tools.approval import (
    request_approval,
    resolve_approval,
)
from pydantic_ai import DeferredToolRequests
from pydantic_ai.messages import ToolCallPart
from pydantic_ai.tools import ToolApproved, ToolDenied
from cairnly_sdk.client.ws_protocol import ApprovalDecision, ApprovalResponseMessage


@pytest.fixture(autouse=True)
def _clear_pending():
    _approval._clear_all_pending_for_tests()
    yield
    _approval._clear_all_pending_for_tests()


class _bind_reactor:
    """Bind a per-turn ChatStream and run ``react(event_type, payload)`` on each
    published event.

    The approval *request* is now published into the turn stream (turn_context);
    these tests react to it (resolving the pending future) exactly as the old
    approval emitter did. Subscriber is critical so events drain promptly.
    """

    def __init__(self, react) -> None:
        self._react = react
        self._stream = ChatStream(chat_id="test", maxsize=64)
        self._token = None

    async def __aenter__(self) -> _bind_reactor:
        async def _on(event) -> None:
            wire = event.to_wire()
            etype = wire.pop("type")
            await self._react(etype, wire)

        self._stream.subscribe(_on, critical=True)
        self._token = bind_turn_stream(self._stream)
        return self

    async def __aexit__(self, *exc) -> None:
        if self._token is not None:
            reset_turn_stream(self._token)
        await self._stream.aclose(TurnOutcome.COMPLETED, critical_timeout=2.0)


async def test_emitter_receives_wire_event_and_decisions_map_back() -> None:
    captured: dict[str, object] = {}

    async def emitter(event_type: str, payload: dict) -> None:
        captured["event_type"] = event_type
        captured["payload"] = payload
        # Simulate client responding immediately with approve for one, deny for the other.
        request_id = payload["request_id"]
        resolve_approval(
            request_id,
            ApprovalResponseMessage(
                request_id=request_id,
                decisions={
                    "call-1": ApprovalDecision(approved=True),
                    "call-2": ApprovalDecision(approved=False, message="nope"),
                },
            ),
        )

    async with _bind_reactor(emitter):
        requests = DeferredToolRequests(
            approvals=[
                ToolCallPart(tool_call_id="call-1", tool_name="write_file", args={"path": "a.txt"}),
                ToolCallPart(tool_call_id="call-2", tool_name="execute", args={"command": "rm -rf /"}),
            ],
            calls=[],
        )
        results = await request_approval(requests, timeout=5.0)

    assert captured["event_type"] == "approval_request"
    payload_calls = captured["payload"]["tool_calls"]
    assert {c["tool_call_id"] for c in payload_calls} == {"call-1", "call-2"}

    assert isinstance(results.approvals["call-1"], ToolApproved)
    assert isinstance(results.approvals["call-2"], ToolDenied)
    assert results.approvals["call-2"].message == "nope"


async def test_missing_decision_is_denied_with_explanation() -> None:
    async def emitter(event_type: str, payload: dict) -> None:
        request_id = payload["request_id"]
        # Respond with no decisions — should be treated as denial.
        resolve_approval(
            request_id,
            ApprovalResponseMessage(request_id=request_id, decisions={}),
        )

    async with _bind_reactor(emitter):
        requests = DeferredToolRequests(
            approvals=[
                ToolCallPart(tool_call_id="c1", tool_name="write_file", args={}),
            ],
            calls=[],
        )
        results = await request_approval(requests, timeout=5.0)

    decision = results.approvals["c1"]
    assert isinstance(decision, ToolDenied)
    assert "did not respond" in decision.message.lower()


async def test_timeout_denies_everything() -> None:
    async def silent_emitter(event_type: str, payload: dict) -> None:
        pass  # never respond

    async with _bind_reactor(silent_emitter):
        requests = DeferredToolRequests(
            approvals=[
                ToolCallPart(tool_call_id="c1", tool_name="write_file", args={}),
            ],
            calls=[],
        )
        results = await request_approval(requests, timeout=0.2)

    decision = results.approvals["c1"]
    assert isinstance(decision, ToolDenied)


async def test_default_waits_until_decision_without_timeout() -> None:
    captured_request_id: str | None = None
    emitted = asyncio.Event()
    task: asyncio.Task | None = None

    async def delayed_emitter(event_type: str, payload: dict) -> None:
        nonlocal captured_request_id
        captured_request_id = payload["request_id"]
        emitted.set()

    async with _bind_reactor(delayed_emitter):
        try:
            requests = DeferredToolRequests(
                approvals=[
                    ToolCallPart(tool_call_id="c1", tool_name="write_file", args={}),
                ],
                calls=[],
            )
            task = asyncio.create_task(request_approval(requests))
            await asyncio.wait_for(emitted.wait(), timeout=1.0)

            await asyncio.sleep(0)
            assert not task.done()
            assert captured_request_id is not None

            resolve_approval(
                captured_request_id,
                ApprovalResponseMessage(
                    request_id=captured_request_id,
                    decisions={"c1": ApprovalDecision(approved=True)},
                ),
            )
            results = await asyncio.wait_for(task, timeout=1.0)
        finally:
            if task is not None and not task.done():
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task

    assert isinstance(results.approvals["c1"], ToolApproved)
    assert captured_request_id not in _approval._PENDING


async def test_no_stream_bound_denies_after_timeout() -> None:
    """With no per-turn stream bound, the approval_request fact reaches no one;
    request_approval must not hang — it denies once the (short) timeout elapses.

    (Replaces the old ``test_no_emitter_bound_raises``: the publish path is now a
    graceful no-op when unbound rather than a hard RuntimeError.)"""
    results = await request_approval(
        DeferredToolRequests(
            approvals=[
                ToolCallPart(tool_call_id="c1", tool_name="write_file", args={}),
            ],
            calls=[],
        ),
        timeout=0.2,
    )
    assert isinstance(results.approvals["c1"], ToolDenied)


async def test_no_stream_bound_without_timeout_waits_until_cancelled() -> None:
    task = asyncio.create_task(
        request_approval(
            DeferredToolRequests(
                approvals=[
                    ToolCallPart(tool_call_id="c1", tool_name="write_file", args={}),
                ],
                calls=[],
            )
        )
    )
    try:
        with pytest.raises(asyncio.TimeoutError):
            await asyncio.wait_for(asyncio.shield(task), timeout=0.1)
        assert not task.done()
        assert len(_approval._PENDING) == 1
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
    assert _approval._PENDING == {}


async def test_persist_true_appends_a_permissions_rule(tmp_path: Path) -> None:
    """A decision carrying ``persist=True`` writes a matching rule to
    ``.cairnly/permissions.json`` before the run resumes."""
    from local_runtime.harness.permissions import load_permissions

    project = tmp_path / "project"
    project.mkdir()
    evaluator = load_permissions(project, global_file=tmp_path / "nonexistent.json")

    async def emitter(event_type: str, payload: dict) -> None:
        request_id = payload["request_id"]
        resolve_approval(
            request_id,
            ApprovalResponseMessage(
                request_id=request_id,
                decisions={
                    "call-1": ApprovalDecision(approved=True, persist=True),
                },
            ),
        )

    async with _bind_reactor(emitter):
        requests = DeferredToolRequests(
            approvals=[
                ToolCallPart(
                    tool_call_id="call-1",
                    tool_name="execute",
                    args={"command": "git status"},
                ),
            ],
            calls=[],
        )
        await request_approval(requests, timeout=5.0, permissions=evaluator)

    # Rule written to project file.
    persisted_path = project / ".cairnly" / "permissions.json"
    assert persisted_path.exists()
    import json as _json

    raw = _json.loads(persisted_path.read_text())
    # persist without an explicit pattern defaults to the binary family so
    # later git subcommands stop re-prompting.
    assert raw["rules"] == [
        {"tool": "execute", "pattern": "git*", "action": "allow"},
    ]
    assert evaluator.evaluate("execute", {"command": "git status"}) == "allow"
    assert evaluator.evaluate("execute", {"command": "git status --short"}) == "allow"
    assert evaluator.evaluate("execute", {"command": "git log --oneline"}) == "allow"


# ── Capability-level check: edit mode really marks writes as requiring approval


async def _run_a_write(mode: str, tmp_path: Path):
    """A real agent run whose model asks to write one file."""
    from local_runtime.harness.capabilities.console.capability import HarnessConsoleCapability
    from local_runtime.harness.deps import HarnessDeps
    from local_runtime.harness.factory import build_backend
    from pydantic_ai import Agent
    from pydantic_ai.models.test import TestModel

    agent = Agent(
        TestModel(call_tools=["write"]),
        capabilities=[HarnessConsoleCapability(mode=mode)],
        deps_type=HarnessDeps,
        output_type=[str, DeferredToolRequests],
    )
    result = await agent.run("write a note", deps=HarnessDeps(backend=build_backend(tmp_path)))
    return result.output


def _written(tmp_path: Path) -> list[Path]:
    return [path for path in tmp_path.rglob("*") if path.is_file() and ".cairnly" not in path.parts]


async def test_edit_mode_write_tool_requires_approval(tmp_path: Path) -> None:
    """Edit mode stops for approval before a file write reaches the disk."""
    output = await _run_a_write("edit", tmp_path)
    assert isinstance(output, DeferredToolRequests)
    assert [call.tool_name for call in output.approvals] == ["write"]
    assert _written(tmp_path) == []


async def test_dangerous_edit_mode_write_tool_is_autorun(tmp_path: Path) -> None:
    output = await _run_a_write("dangerous-edit", tmp_path)
    assert not isinstance(output, DeferredToolRequests)
    assert len(_written(tmp_path)) == 1


async def test_persist_with_pattern_appends_a_scoped_rule(tmp_path: Path) -> None:
    """A persist decision carrying a matching ``pattern`` writes that pattern
    (not the exact target) to ``.cairnly/permissions.json``."""
    from local_runtime.harness.permissions import load_permissions

    project = tmp_path / "project"
    project.mkdir()
    evaluator = load_permissions(project, global_file=tmp_path / "nonexistent.json")

    async def emitter(event_type: str, payload: dict) -> None:
        # The request advertises scope choices for the call.
        call = payload["tool_calls"][0]
        assert {"label": "All files under src/app/", "pattern": "src/app/*"} in (
            call["persist_options"]
        )
        resolve_approval(
            payload["request_id"],
            ApprovalResponseMessage(
                request_id=payload["request_id"],
                decisions={
                    "call-1": ApprovalDecision(
                        approved=True, persist=True, pattern="src/app/*"
                    ),
                },
            ),
        )

    async with _bind_reactor(emitter):
        requests = DeferredToolRequests(
            approvals=[
                ToolCallPart(
                    tool_call_id="call-1",
                    tool_name="write_file",
                    args={"path": "src/app/main.py", "content": "x"},
                ),
            ],
            calls=[],
        )
        await request_approval(requests, timeout=5.0, permissions=evaluator)

    import json as _json

    raw = _json.loads((project / ".cairnly" / "permissions.json").read_text())
    assert raw["rules"] == [
        {"tool": "write_file", "pattern": "src/app/*", "action": "allow"},
    ]
    # The rule now covers sibling files under the same directory…
    assert evaluator.evaluate("write_file", {"path": "src/app/other.py"}) == "allow"
    # …but not files elsewhere.
    assert evaluator.evaluate("write_file", {"path": "docs/readme.md"}) == "ask"


async def test_persist_with_mismatched_pattern_falls_back_to_exact_target(
    tmp_path: Path,
) -> None:
    """A pattern that does not match the call's target is ignored (fail-safe)."""
    from local_runtime.harness.permissions import load_permissions

    project = tmp_path / "project"
    project.mkdir()
    evaluator = load_permissions(project, global_file=tmp_path / "nonexistent.json")

    async def emitter(event_type: str, payload: dict) -> None:
        resolve_approval(
            payload["request_id"],
            ApprovalResponseMessage(
                request_id=payload["request_id"],
                decisions={
                    "call-1": ApprovalDecision(
                        approved=True, persist=True, pattern="docs/*"
                    ),
                },
            ),
        )

    async with _bind_reactor(emitter):
        requests = DeferredToolRequests(
            approvals=[
                ToolCallPart(
                    tool_call_id="call-1",
                    tool_name="write_file",
                    args={"path": "src/app/main.py", "content": "x"},
                ),
            ],
            calls=[],
        )
        await request_approval(requests, timeout=5.0, permissions=evaluator)

    import json as _json

    raw = _json.loads((project / ".cairnly" / "permissions.json").read_text())
    assert raw["rules"] == [
        {"tool": "write_file", "pattern": "src/app/main.py", "action": "allow"},
    ]


async def test_persist_pattern_for_cd_chained_execute_command(
    tmp_path: Path,
) -> None:
    """The prefix scope suggested for ``cd <ws> && git rev-parse …`` persists
    and then auto-allows both bare and cd-chained forms."""
    from local_runtime.harness.permissions import load_permissions

    project = tmp_path / "project"
    project.mkdir()
    evaluator = load_permissions(project, global_file=tmp_path / "nonexistent.json")
    command = f"cd {project} && git rev-parse --show-toplevel"

    async def emitter(event_type: str, payload: dict) -> None:
        call = payload["tool_calls"][0]
        assert {
            "label": "Any `git rev-parse` command",
            "pattern": "git rev-parse*",
        } in call["persist_options"]
        resolve_approval(
            payload["request_id"],
            ApprovalResponseMessage(
                request_id=payload["request_id"],
                decisions={
                    "call-1": ApprovalDecision(
                        approved=True, persist=True, pattern="git rev-parse*"
                    ),
                },
            ),
        )

    async with _bind_reactor(emitter):
        requests = DeferredToolRequests(
            approvals=[
                ToolCallPart(
                    tool_call_id="call-1",
                    tool_name="execute",
                    args={"command": command},
                ),
            ],
            calls=[],
        )
        await request_approval(requests, timeout=5.0, permissions=evaluator)

    import json as _json

    raw = _json.loads((project / ".cairnly" / "permissions.json").read_text())
    assert raw["rules"] == [
        {"tool": "execute", "pattern": "git rev-parse*", "action": "allow"},
    ]
    assert evaluator.evaluate("execute", {"command": "git rev-parse HEAD"}) == "allow"
    assert (
        evaluator.evaluate("execute", {"command": f"cd {project} && git rev-parse HEAD"})
        == "allow"
    )


async def test_persist_rejects_pattern_not_in_offered_options(tmp_path: Path) -> None:
    """A client pattern that was never offered (e.g. '*') must not be persisted
    verbatim — it falls back to the exact target."""
    from local_runtime.harness.permissions import load_permissions

    project = tmp_path / "project"
    project.mkdir()
    evaluator = load_permissions(project, global_file=tmp_path / "nonexistent.json")

    async def emitter(event_type: str, payload: dict) -> None:
        resolve_approval(
            payload["request_id"],
            ApprovalResponseMessage(
                request_id=payload["request_id"],
                decisions={
                    "call-1": ApprovalDecision(approved=True, persist=True, pattern="*"),
                },
            ),
        )

    async with _bind_reactor(emitter):
        requests = DeferredToolRequests(
            approvals=[
                ToolCallPart(
                    tool_call_id="call-1",
                    tool_name="execute",
                    args={"command": "ls"},
                ),
            ],
            calls=[],
        )
        await request_approval(requests, timeout=5.0, permissions=evaluator)

    import json as _json

    raw = _json.loads((project / ".cairnly" / "permissions.json").read_text())
    assert raw["rules"] == [{"tool": "execute", "pattern": "ls", "action": "allow"}]
    # The blanket '*' rule was refused, so unrelated commands still prompt.
    assert evaluator.evaluate("execute", {"command": "rm -rf /"}) != "allow"


async def test_auto_question_timeout_returns_away_without_approving_a_tool():
    async def ignore(*_):
        pass
    requests = DeferredToolRequests(approvals=[ToolCallPart(
        tool_name='ask_user_question', tool_call_id='q', args={'questions': [{'question': 'Which color?'}]},
    )])
    async with _bind_reactor(ignore):
        results = await request_approval(requests, auto_mode=True, question_timeout=0.01)
    assert isinstance(results.approvals['q'], ToolDenied)
    assert results.approvals['q'].message == 'User is away pick wisely and complete the task'
    assert not _approval._PENDING


async def test_question_timeout_does_not_resolve_mixed_permission_requests():
    updated = asyncio.Event()
    request_ids = []
    async def react(event_type, payload):
        if event_type == 'approval_request':
            request_ids.append(payload['request_id'])
            if len(payload['tool_calls']) == 1:
                assert payload['tool_calls'][0]['tool_call_id'] == 'cmd'
                updated.set()
    requests = DeferredToolRequests(approvals=[
        ToolCallPart(tool_name='ask_user_question', tool_call_id='q', args={'questions': []}),
        ToolCallPart(tool_name='execute', tool_call_id='cmd', args={'command': 'deploy'}),
    ])
    async with _bind_reactor(react):
        task = asyncio.create_task(request_approval(requests, auto_mode=True, question_timeout=0.01))
        await asyncio.wait_for(updated.wait(), 1)
        assert not task.done()
        resolve_approval(request_ids[-1], ApprovalResponseMessage(
            request_id=request_ids[-1], decisions={'cmd': ApprovalDecision(approved=False)},
        ))
        result = await task
    assert isinstance(result.approvals['cmd'], ToolDenied)
    assert result.approvals['q'].message == 'User is away pick wisely and complete the task'


async def test_late_question_answer_does_not_resolve_a_remaining_command():
    command_only = asyncio.Event()
    request_id = None

    async def react(event_type, payload):
        nonlocal request_id
        if event_type == 'approval_request' and len(payload['tool_calls']) == 1:
            request_id = payload['request_id']
            command_only.set()

    requests = DeferredToolRequests(approvals=[
        ToolCallPart(tool_name='ask_user_question', tool_call_id='q', args={'questions': []}),
        ToolCallPart(tool_name='execute', tool_call_id='cmd', args={'command': 'deploy'}),
    ])
    async with _bind_reactor(react):
        task = asyncio.create_task(request_approval(requests, auto_mode=True, question_timeout=0.01))
        await asyncio.wait_for(command_only.wait(), 1)
        assert request_id is not None
        assert resolve_approval(request_id, ApprovalResponseMessage.model_validate({
            'request_id': request_id,
            'answers': {'q': {'answers': ['late']}},
        }))
        await asyncio.sleep(0)
        assert not task.done()
        assert resolve_approval(request_id, ApprovalResponseMessage(
            request_id=request_id,
            decisions={'cmd': ApprovalDecision(approved=False)},
        ))
        result = await task
    assert result.approvals['q'].message == 'User is away pick wisely and complete the task'
    assert isinstance(result.approvals['cmd'], ToolDenied)


async def test_a_question_timeout_applies_without_auto_mode():
    """The caller decides who gets a timeout -- a goal run gets one without
    Auto mode -- so a timeout alone expires the question. The command in the
    same batch still waits for an explicit decision."""

    command_only = asyncio.Event()
    request_ids = []

    async def react(event_type, payload):
        if event_type == 'approval_request':
            request_ids.append(payload['request_id'])
            if [c['tool_call_id'] for c in payload['tool_calls']] == ['cmd']:
                command_only.set()

    requests = DeferredToolRequests(approvals=[
        ToolCallPart(tool_name='ask_user_question', tool_call_id='q', args={'questions': []}),
        ToolCallPart(tool_name='execute', tool_call_id='cmd', args={'command': 'deploy'}),
    ])
    async with _bind_reactor(react):
        task = asyncio.create_task(request_approval(requests, auto_mode=False, question_timeout=0.01))
        await asyncio.wait_for(command_only.wait(), 1)
        await asyncio.sleep(0.02)
        assert not task.done(), 'the command approval keeps waiting'
        resolve_approval(request_ids[-1], ApprovalResponseMessage(
            request_id=request_ids[-1], decisions={'cmd': ApprovalDecision(approved=True)},
        ))
        result = await task
    assert result.approvals['q'].message == 'User is away pick wisely and complete the task'
    assert isinstance(result.approvals['cmd'], ToolApproved)


@pytest.mark.parametrize('auto_mode', [False, True])
async def test_question_timeout_is_opt_in(auto_mode):
    question_timeout = None
    published = asyncio.Event()
    async def react(*_):
        published.set()
    async with _bind_reactor(react):
        task = asyncio.create_task(request_approval(DeferredToolRequests(approvals=[
            ToolCallPart(tool_name='ask_user_question', tool_call_id='q', args={'questions': []}),
        ]), auto_mode=auto_mode, question_timeout=question_timeout))
        await asyncio.wait_for(published.wait(), 1)
        await asyncio.sleep(0.02)
        assert not task.done()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert not _approval._PENDING


async def test_answer_before_timeout_is_preserved():
    async def react(event_type, payload):
        response = ApprovalResponseMessage.model_validate({
            'request_id': payload['request_id'],
            'answers': {'q': {'answers': ['blue']}},
        })
        resolve_approval(payload['request_id'], response)
    async with _bind_reactor(react):
        results = await request_approval(DeferredToolRequests(approvals=[
            ToolCallPart(tool_name='ask_user_question', tool_call_id='q', args={'questions': []}),
        ]), auto_mode=True, question_timeout=1)
    assert isinstance(results.approvals['q'], ToolApproved)
    assert results.approvals['q'].override_args['answers'] == ['blue']


async def test_question_deadline_is_published_and_checkpointed_only_for_timed_questions():
    import time
    published = []
    checkpoints = []

    async def emit(kind, payload):
        published.append(payload)
        resolve_approval(payload['request_id'], ApprovalResponseMessage(
            request_id=payload['request_id'], decisions={},
        ))

    async def checkpoint(request_id, calls):
        checkpoints.append(calls)

    requests = DeferredToolRequests(approvals=[
        ToolCallPart(tool_name='ask_user_question', tool_call_id='q', args={}),
        ToolCallPart(tool_name='execute', tool_call_id='cmd', args={'command': 'echo hi'}),
    ])
    before = time.time()
    async with _bind_reactor(emit):
        await request_approval(requests, auto_mode=True, question_timeout=60, on_published=checkpoint)
    calls = published[0]['tool_calls']
    assert before + 60 <= calls[0]['question_timeout_at'] <= time.time() + 60
    assert 'question_timeout_at' not in calls[1]
    assert checkpoints[0] == calls
    published.clear()
    async with _bind_reactor(emit):
        await request_approval(requests, auto_mode=True, question_timeout=None)
    assert all('question_timeout_at' not in c for c in published[0]['tool_calls'])
