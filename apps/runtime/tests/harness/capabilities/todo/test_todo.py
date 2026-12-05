from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

import pytest
from local_runtime.chat.stream.stream import ChatStream, TurnOutcome
from local_runtime.chat.stream.turn_context import bind_turn_stream, reset_turn_stream
from local_runtime.harness.capabilities.core.compaction_context import (
    collect_compaction_context,
)
from local_runtime.harness.capabilities.todo.capability import RuntimeTodoCapability
from local_runtime.harness.capabilities.todo.storage import ChatTodoStorage
from local_runtime.harness.factory import build_capabilities
from local_runtime.plugins.capability import offers_tool
from pydantic_ai import Agent
from pydantic_ai.messages import (
    ModelMessage,
    ModelRequest,
    ModelResponse,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
)
from pydantic_ai.models.function import AgentInfo, FunctionModel
from pydantic_ai_todo import Todo
from tests.builtin_plugins import builtin_snapshot


class _bind_emit:
    """Bridge the legacy ``emit(event_type, payload)`` collector onto the new
    per-turn ChatStream binding.

    Capability emit helpers now publish into the turn stream via turn_context;
    this binds a stream whose critical subscriber forwards each event to the
    test's ``emit`` callback. ``aclose`` on exit drains every queued event
    before the assertions that follow the ``async with`` block.
    """

    def __init__(self, emit) -> None:
        self._emit = emit
        self._stream = ChatStream(chat_id="test", maxsize=256)
        self._token = None

    async def __aenter__(self) -> _bind_emit:
        async def _forward(event) -> None:
            wire = event.to_wire()
            etype = wire.pop("type")
            await self._emit(etype, wire)

        self._stream.subscribe(_forward, critical=True)
        self._token = bind_turn_stream(self._stream)
        return self

    async def __aexit__(self, *exc) -> None:
        if self._token is not None:
            reset_turn_stream(self._token)
        await self._stream.aclose(TurnOutcome.COMPLETED, critical_timeout=2.0)


class FakeChatService:
    def __init__(self, extra: dict[str, Any] | None = None) -> None:
        self.updates: list[tuple[str, str, dict[str, Any]]] = []
        self.extra = dict(extra or {})

    async def get_chat(self, chat_id: str, user_id: str) -> Any:
        await asyncio.sleep(0)
        return SimpleNamespace(chat_id=chat_id, user_id=user_id, extra=dict(self.extra))

    async def update_chat(
        self,
        chat_id: str,
        user_id: str,
        *,
        extra_updates: dict[str, Any],
    ) -> None:
        await asyncio.sleep(0)
        self.extra = {**self.extra, **extra_updates}
        self.updates.append((chat_id, user_id, extra_updates))


def _tool_def(name: str) -> Any:
    return SimpleNamespace(name=name)


def test_chat_todo_storage_roundtrip_via_extra() -> None:
    extra = {
        "todos": [
            {
                "id": "t1",
                "content": "Do the thing",
                "status": "pending",
                "active_form": "Doing the thing",
            }
        ]
    }
    storage = ChatTodoStorage.from_chat_extra(extra)
    assert [t.id for t in storage.todos] == ["t1"]

    storage.todos = [
        *storage.todos,
        Todo(id="t2", content="Other", status="in_progress", active_form="Othering"),
    ]
    dumped = storage.dump()
    assert [t["id"] for t in dumped] == ["t1", "t2"]


@pytest.mark.asyncio
async def test_chat_todo_storage_async_methods_persist_to_chat_extra() -> None:
    chat_service = FakeChatService()
    storage = ChatTodoStorage.from_chat_extra(
        {},
        chat_service=chat_service,
        chat_id="chat-1",
        user_id="user-1",
    )

    await storage.add_todo(
        Todo(
            id="a",
            content="Run tests",
            status="pending",
            active_form="Running tests",
        )
    )
    await storage.update_todo("a", status="completed")
    await storage.remove_todo("a")

    assert [update[0:2] for update in chat_service.updates] == [
        ("chat-1", "user-1"),
        ("chat-1", "user-1"),
        ("chat-1", "user-1"),
    ]
    assert chat_service.updates[0][2]["todos"][0]["status"] == "pending"
    assert chat_service.updates[1][2]["todos"][0]["status"] == "completed"
    assert chat_service.updates[2][2]["todos"] == []


@pytest.mark.asyncio
async def test_chat_todo_storage_merges_concurrent_adds_from_two_instances() -> None:
    chat_service = FakeChatService(extra={"todos": []})
    storage_a = ChatTodoStorage.from_chat_extra(
        {},
        chat_service=chat_service,
        chat_id="chat-merge",
        user_id="user-1",
    )
    storage_b = ChatTodoStorage.from_chat_extra(
        {},
        chat_service=chat_service,
        chat_id="chat-merge",
        user_id="user-1",
    )

    await asyncio.gather(
        storage_a.add_todo(
            Todo(
                id="a",
                content="Run tests",
                status="pending",
                active_form="Running tests",
            )
        ),
        storage_b.add_todo(
            Todo(
                id="b",
                content="Build app",
                status="pending",
                active_form="Building app",
            )
        ),
    )

    final_ids = {todo["id"] for todo in chat_service.extra["todos"]}
    assert final_ids == {"a", "b"}


@pytest.mark.asyncio
async def test_chat_todo_storage_preserves_concurrent_updates_from_two_instances() -> None:
    initial = {
        "todos": [
            {
                "id": "a",
                "content": "Run tests",
                "status": "pending",
                "active_form": "Running tests",
            },
            {
                "id": "b",
                "content": "Build app",
                "status": "pending",
                "active_form": "Building app",
            },
        ]
    }
    chat_service = FakeChatService(extra=initial)
    storage_a = ChatTodoStorage.from_chat_extra(
        initial,
        chat_service=chat_service,
        chat_id="chat-update",
        user_id="user-1",
    )
    storage_b = ChatTodoStorage.from_chat_extra(
        initial,
        chat_service=chat_service,
        chat_id="chat-update",
        user_id="user-1",
    )

    await asyncio.gather(
        storage_a.update_todo("a", status="completed"),
        storage_b.update_todo("b", status="in_progress"),
    )

    final = {todo["id"]: todo["status"] for todo in chat_service.extra["todos"]}
    assert final == {"a": "completed", "b": "in_progress"}


async def test_the_plugin_binds_the_list_to_the_agents_chat() -> None:
    chat_service = FakeChatService()
    todo = Todo(id="a", content="A", status="pending", active_form="Doing A")
    chat_service.extra = {"todos": [todo.model_dump()]}
    caps, _ = build_capabilities(
        "edit",
        chat_id="chat-1",
        user_id="user-1",
        chat=SimpleNamespace(chat_id="chat-1", extra=dict(chat_service.extra)),
        plugins=builtin_snapshot(chat_service),
    )
    [capability] = [c for c in caps if isinstance(c, RuntimeTodoCapability)]

    await capability.async_storage.update_todo("a", status="completed")

    assert [todo["status"] for todo in chat_service.extra["todos"]] == ["completed"]


def test_without_the_plugin_there_are_no_todo_tools() -> None:
    caps, _ = build_capabilities("edit")
    assert not offers_tool(caps, "write_todos")
    caps, _ = build_capabilities("edit", plugins=builtin_snapshot())
    assert offers_tool(caps, "write_todos")


@pytest.mark.asyncio
async def test_todo_state_event_emits_for_in_place_status_update() -> None:
    events: list[tuple[str, dict]] = []
    chat_service = FakeChatService()

    async def emit(event_type: str, payload: dict) -> None:
        events.append((event_type, payload))

    async with _bind_emit(emit):
        storage = ChatTodoStorage(
            [
                Todo(
                    id="t1",
                    content="Run tests",
                    status="pending",
                    active_form="Running tests",
                )
            ],
            chat_service=chat_service,
            chat_id="chat-1",
            user_id="user-1",
        )
        capability = RuntimeTodoCapability(storage)

        async def handler(_args: dict) -> str:
            storage.todos[0].status = "completed"
            return "ok"

        result = await capability.wrap_tool_execute(
            None,
            call=None,
            tool_def=_tool_def("update_todo_status"),
            args={},
            handler=handler,
        )

    assert result == (
        "ok\n\nCurrent todos:\n1. [x] [t1] Run tests\n\n"
        "Summary: 1 completed, 0 in progress, 0 pending"
    )
    assert chat_service.updates[-1][2]["todos"][0]["status"] == "completed"
    assert events == [
        (
            "todo_state",
            {
                "todos": [
                    {
                        "id": "t1",
                        "content": "Run tests",
                        "status": "completed",
                        "active_form": "Running tests",
                        "parent_id": None,
                        "depends_on": [],
                    }
                ]
            },
        )
    ]


@pytest.mark.asyncio
async def test_todo_state_event_skips_read_and_noop_calls() -> None:
    events: list[tuple[str, dict]] = []

    async def emit(event_type: str, payload: dict) -> None:
        events.append((event_type, payload))

    storage = ChatTodoStorage(
        [
            Todo(
                id="t1",
                content="Run tests",
                status="pending",
                active_form="Running tests",
            )
        ]
    )
    capability = RuntimeTodoCapability(storage)

    async def handler(_args: dict) -> str:
        return "ok"

    async with _bind_emit(emit):
        await capability.wrap_tool_execute(
            None,
            call=None,
            tool_def=_tool_def("read_todos"),
            args={},
            handler=handler,
        )
        await capability.wrap_tool_execute(
            None,
            call=None,
            tool_def=_tool_def("write_todos"),
            args={},
            handler=handler,
        )

    assert events == []


@pytest.mark.asyncio
async def test_todo_state_event_emits_changed_todos_before_reraising() -> None:
    events: list[tuple[str, dict]] = []

    async def emit(event_type: str, payload: dict) -> None:
        events.append((event_type, payload))

    storage = ChatTodoStorage(
        [
            Todo(
                id="t1",
                content="Run tests",
                status="pending",
                active_form="Running tests",
            )
        ]
    )
    capability = RuntimeTodoCapability(storage)

    async def handler(_args: dict) -> str:
        storage.todos = [
            Todo(
                id="t1",
                content="Run tests",
                status="completed",
                active_form="Running tests",
            )
        ]
        raise RuntimeError("tool failed after mutation")

    async with _bind_emit(emit):
        with pytest.raises(RuntimeError, match="tool failed after mutation"):
            await capability.wrap_tool_execute(
                None,
                call=None,
                tool_def=_tool_def("write_todos"),
                args={},
                handler=handler,
            )

    assert events == [
        (
            "todo_state",
            {
                "todos": [
                    {
                        "id": "t1",
                        "content": "Run tests",
                        "status": "completed",
                        "active_form": "Running tests",
                        "parent_id": None,
                        "depends_on": [],
                    }
                ]
            },
        )
    ]


def _todo(todo_id: str, status: str) -> Todo:
    return Todo(id=todo_id, content=f"Task {todo_id}", status=status, active_form="Working")


@pytest.mark.asyncio
async def test_todo_updates_keep_instructions_stable_and_return_the_list() -> None:
    """A todo change must not alter the system prompt (that re-bills the whole
    conversation's prompt prefix); the tool result carries the list instead."""
    storage = ChatTodoStorage()
    requests: list[ModelRequest] = []

    def model(messages: list[ModelMessage], _info: AgentInfo) -> ModelResponse:
        requests.append(messages[-1])
        if len(requests) == 1:
            todos = [{"content": "Run tests", "status": "in_progress", "active_form": "Running"}]
            return ModelResponse(parts=[ToolCallPart("write_todos", {"todos": todos})])
        if len(requests) == 2:
            args = {"todo_id": storage.todos[0].id, "status": "completed"}
            return ModelResponse(parts=[ToolCallPart("update_todo_status", args)])
        return ModelResponse(parts=[TextPart("done")])

    async def ignore(_event_type: str, _payload: dict) -> None:
        return None

    agent = Agent(FunctionModel(model), capabilities=[RuntimeTodoCapability(storage)])
    async with _bind_emit(ignore):
        await agent.run("plan and run the tests")

    instructions = {request.instructions for request in requests}
    assert len(instructions) == 1
    assert "Run tests" not in next(iter(instructions))
    returns = [
        part.content
        for request in requests
        for part in request.parts
        if isinstance(part, ToolReturnPart)
    ]
    todo_id = storage.todos[0].id
    assert f"1. [*] [{todo_id}] Run tests" in returns[0]
    assert f"1. [x] [{todo_id}] Run tests" in returns[1]


@pytest.mark.asyncio
async def test_the_model_may_keep_several_tasks_in_progress_and_need_not_reread() -> None:
    """Several tasks can be in progress at once, and every mutating todo tool
    returns the list, so neither the guidance nor the tool definitions ask for
    one task at a time or a read_todos after each update."""
    seen: list[AgentInfo] = []

    def model(_messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        seen.append(info)
        return ModelResponse(parts=[TextPart("done")])

    agent = Agent(FunctionModel(model), capabilities=[RuntimeTodoCapability(ChatTodoStorage())])
    await agent.run("hi")

    instructions = seen[0].instructions or ""
    assert "Several tasks can be in progress at once" in instructions
    assert "exactly one task" not in instructions.lower()
    tools = {tool.name: tool.description or "" for tool in seen[0].function_tools}
    assert "Exactly ONE" not in tools["write_todos"]
    assert "Several tasks can be `in_progress` at once" in tools["write_todos"]
    assert "call read_todos to find the next task" not in tools["update_todo_status"]
    assert "read the current todo list (read_todos) before updating" not in tools["update_todo_status"]
    assert "The result shows the current list" in tools["update_todo_status"]
    assert "Use read_todos before starting any task" not in tools["read_todos"]
    assert "After completing a task, to find the next task" not in tools["read_todos"]


@pytest.mark.asyncio
async def test_any_work_beyond_one_action_is_tracked_in_the_list() -> None:
    """Upstream keeps a list only for three or more steps and says to skip
    anything smaller, so most work went untracked. Here any task beyond a
    direct answer or a single quick action gets a list, kept current, and
    the final response leaves open only what remains."""
    seen: list[AgentInfo] = []

    def model(_messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        seen.append(info)
        return ModelResponse(parts=[TextPart("done")])

    agent = Agent(FunctionModel(model), capabilities=[RuntimeTodoCapability(ChatTodoStorage())])
    await agent.run("hi")

    instructions = " ".join((seen[0].instructions or "").split())
    assert "Write the list before your first step on any task that takes more than one action" in instructions
    assert "Only a direct answer, or a single quick action, goes without one." in instructions
    assert "Before your final response, bring the list up to date" in instructions
    # What makes a list worth keeping: deliverables, the work left for later,
    # and single-task updates (a live evaluation found process steps, no
    # deferred work, and whole-list rewrites).
    assert "Each task is something the user gets" in instructions
    assert "Reading code and running checks are part of a task, not tasks of their own" in instructions
    assert "Requested work you are not doing now goes on the list as pending" in instructions
    assert "one task at a time with `update_todo_status` rather than rewriting the list" in instructions
    write_todos = next(tool.description or "" for tool in seen[0].function_tools if tool.name == "write_todos")
    assert "Any task with more than one step" in write_todos
    assert "Skip it only for a direct answer that needs no tools, or a single quick action." in write_todos
    assert "**Requested work left for later** — add it as pending" in write_todos
    for upstream in ("3 or more distinct steps", "less than 3 trivial steps", "Just do the task directly"):
        assert upstream not in write_todos


@pytest.mark.asyncio
async def test_unfinished_todos_are_carried_through_compaction() -> None:
    storage = ChatTodoStorage([_todo("a", "completed"), _todo("b", "in_progress")])
    capability = RuntimeTodoCapability(storage)

    carried = await collect_compaction_context([object(), capability])

    assert carried == (
        "Todo list (still in effect):\n1. [x] [a] Task a\n2. [*] [b] Task b\n\n"
        "Summary: 1 completed, 1 in progress, 0 pending"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("todos", [[], [_todo("a", "completed")]])
async def test_finished_or_empty_todos_carry_nothing(todos: list[Todo]) -> None:
    capability = RuntimeTodoCapability(ChatTodoStorage(todos))

    assert await capability.compaction_context() is None
    assert await collect_compaction_context([capability]) is None


@pytest.mark.asyncio
async def test_failing_compaction_context_provider_is_skipped() -> None:
    class Broken:
        async def compaction_context(self) -> str | None:
            raise RuntimeError("storage unavailable")

    class Note:
        async def compaction_context(self) -> str | None:
            return "keep me"

    assert await collect_compaction_context([Broken(), Note()]) == "keep me"
