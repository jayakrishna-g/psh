"""Subagents behave like ``execute``: a bounded wait, then a handoff."""

import asyncio

import pytest
from local_runtime.harness.capabilities.builder import (
    CapabilityBuildContext,
    HarnessCapabilityBuilder,
)
from local_runtime.harness.capabilities.subagent import foreground
from local_runtime.harness.capabilities.subagent.ownership import PARENT_UNAVAILABLE_ANSWER
from local_runtime.harness.capabilities.subagent.provider import (
    STOPPED_BY_USER,
    RuntimeSubAgentCapability,
)
from local_runtime.harness.capabilities.subagent.tool_surface import HIDDEN_DELEGATION_TOOLS
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend
from local_runtime.harness.task_listener import BackgroundTaskListener
from pydantic_ai import Agent
from pydantic_ai.messages import (
    ModelResponse,
    RetryPromptPart,
    TextPart,
    ToolCallPart,
    ToolReturnPart,
    UserPromptPart,
)
from pydantic_ai.models.function import AgentInfo, FunctionModel

CHAT = "chat-1"


@pytest.fixture(autouse=True)
def reachable_test_provider(monkeypatch):
    async def reachable(_endpoint):
        return True

    monkeypatch.setattr(
        "local_runtime.harness.capabilities.subagent.runner.endpoint_reachable",
        reachable,
        raising=False,
    )


@pytest.fixture
def short_wait(monkeypatch):
    monkeypatch.setattr(foreground, "SUBAGENT_FOREGROUND_TIMEOUT_SECONDS", 0.3)


def _returns(messages):
    return [p.content for m in messages for p in m.parts if isinstance(p, ToolReturnPart)]


class Harness:
    """A parent agent with the real subagent capability and task listener."""

    def __init__(self, tmp_path, child, *, listener: bool = True, after_task=None, call=None):
        self.deliveries = []
        self.task_results = []
        self.after_task = after_task

        async def deliver(wakeup):
            self.deliveries.append(wakeup)
            return True

        async def parent(messages, info: AgentInfo):
            self.tools = {tool.name: tool for tool in info.function_tools}
            if not any(isinstance(m, ModelResponse) for m in messages):
                return ModelResponse(parts=[ToolCallPart(
                    "subagent",
                    call or {"description": "Do the work", "prompt": "Do the work", "subagent_type": "general-purpose"},
                    tool_call_id="task-call",
                )])
            results = _returns(messages)
            if len(results) > len(self.task_results):
                self.task_results = results
                follow_up = self.after_task(results[-1]) if self.after_task else None
                if follow_up is not None:
                    return ModelResponse(parts=[follow_up])
            return ModelResponse(parts=[TextPart("parent finished")])

        builder = HarnessCapabilityBuilder(CapabilityBuildContext(
            mode="dangerous-edit",
            workspace_root=tmp_path,
            subagent_model=FunctionModel(child),
            context_window=100000,
        ))
        builder.add_subagents()
        self.capability = next(
            c for c in builder.capabilities if isinstance(c, RuntimeSubAgentCapability)
        )
        self.listener = BackgroundTaskListener(deliver) if listener else None
        self.deps = HarnessDeps(
            backend=build_backend(tmp_path),
            chat_id=CHAT if listener else None,
            task_listener=self.listener,
            task_managers=(self.capability.task_manager,),
        )
        self.agent = Agent(FunctionModel(parent), capabilities=builder.capabilities)

    @property
    def manager(self):
        return self.capability.task_manager

    def only_handle(self):
        (handle,) = self.manager.handles.values()
        return handle

    async def run(self):
        result = await self.agent.run("Delegate", deps=self.deps)
        self.messages = result.all_messages()
        assert result.output == "parent finished"
        return self.task_results

    async def child_started(self):
        while not self.manager.handles:
            await asyncio.sleep(0.01)
        return next(iter(self.manager.handles))

    async def observe(self):
        from local_runtime.harness.task_listener import subagent_task_snapshots

        await self.listener.observe(
            CHAT, self.deps.backend, subagent_task_snapshots([self.manager])
        )


async def test_the_model_sees_only_what_to_delegate_and_to_whom(tmp_path):
    def child(messages, info):
        return ModelResponse(parts=[TextPart("child finished")])

    harness = Harness(tmp_path, child)
    await harness.run()
    tool = harness.tools["subagent"]
    assert set(tool.parameters_json_schema["properties"]) == {"description", "prompt", "subagent_type"}
    assert set(tool.parameters_json_schema["required"]) == {"description", "prompt", "subagent_type"}
    assert tool.description.startswith("Delegate a self-contained task")
    assert "Available subagent types:" in tool.description and "general-purpose" in tool.description
    assert not HIDDEN_DELEGATION_TOOLS & set(harness.tools)
    assert {"check_subagent", "answer_subagent", "stop_subagent"} <= set(harness.tools)
    assert not {"task", "check_task", "hard_cancel_task"} & set(harness.tools)
    # Named for subagents: a chat's Tasks are commands and subagents alike.
    assert "soft cancellation" not in harness.tools["stop_subagent"].description
    assert harness.tools["check_subagent"].description.startswith("Check a subagent")
    instructions = harness.capability.get_instructions()(None)
    assert "the `subagent` tool" in instructions and "`task`" not in instructions


async def test_the_child_works_on_the_prompt_and_the_user_sees_the_label(tmp_path):
    from local_runtime.harness.task_listener import subagent_task_snapshots

    received = []

    def child(messages, info):
        received.extend(
            part.content for message in messages for part in message.parts
            if isinstance(part, UserPromptPart)
        )
        return ModelResponse(parts=[TextPart("child finished")])

    prompt = "Read src/auth.py and list every place a token is written to a log."
    harness = Harness(tmp_path, child, call={
        "description": "Audit token logging", "prompt": prompt, "subagent_type": "general-purpose",
    })
    assert await harness.run() == ["child finished"]
    assert any(prompt in str(content) for content in received)
    assert not any("Audit token logging" in str(content) for content in received)
    [snapshot] = subagent_task_snapshots([harness.manager])
    assert snapshot["description"] == "Audit token logging"


async def test_a_call_without_a_prompt_is_sent_back_to_the_model(tmp_path):
    def child(messages, info):
        raise AssertionError("no child runs for an invalid call")

    harness = Harness(tmp_path, child, call={"description": "Only a label", "subagent_type": "general-purpose"})
    await harness.run()
    retries = [
        part for message in harness.messages for part in message.parts
        if isinstance(part, RetryPromptPart) and part.tool_name == "subagent"
    ]
    assert retries and "prompt" in str(retries[0].content)
    assert not harness.manager.handles


async def test_a_quick_child_returns_its_result_and_still_has_a_task_row(tmp_path):
    def child(messages, info):
        return ModelResponse(parts=[TextPart("child finished")])

    harness = Harness(tmp_path, child)
    assert await harness.run() == ["child finished"]
    handle = harness.only_handle()
    assert getattr(handle.status, "value", handle.status) == "completed"
    assert harness.listener.list_active(CHAT) == []
    assert harness.deliveries == []


async def test_a_long_child_is_handed_off_watched_and_outlives_the_turn(tmp_path, short_wait):
    release = asyncio.Event()

    async def child(messages, info):
        await release.wait()
        return ModelResponse(parts=[TextPart("child finished late")])

    harness = Harness(tmp_path, child)
    (result,) = await harness.run()
    task_id = next(iter(harness.manager.handles))
    assert f"Subagent {task_id} continues in the background" in result
    assert harness.only_handle().detached is True
    # A reloading client learns about the handoff from the activity snapshot.
    assert harness.only_handle().activity[task_id]["handedOff"] is True
    assert harness.listener.is_monitoring(CHAT, task_id, harness.manager)
    assert task_id in harness.manager.tasks, "The turn must neither wait for nor cancel it"

    release.set()
    while task_id in harness.manager.tasks:
        await asyncio.sleep(0.01)
    await harness.observe()
    (wakeup,) = harness.deliveries
    assert (wakeup.event, wakeup.exit_code) == ("exit", 0)
    assert wakeup.payload["result"] == "child finished late"


async def test_a_handed_off_child_is_recorded_so_a_restart_can_report_it(
    tmp_path, short_wait, tmp_session_factory,
):
    from local_runtime.chat.task_records import BackgroundTaskRecorder
    from local_runtime.harness.task_listener import subagent_task_snapshots
    from local_runtime.persistence.sql.background_task_store import SqliteBackgroundTaskStore
    from local_runtime.persistence.sql.chat_store import SqliteChatStore

    release = asyncio.Event()

    async def child(messages, info):
        await release.wait()
        return ModelResponse(parts=[TextPart("never seen")])

    await SqliteChatStore(tmp_session_factory).create_chat(user_id="user", chat_id=CHAT)
    harness = Harness(tmp_path, child)
    await harness.run()
    recorder = BackgroundTaskRecorder(SqliteBackgroundTaskStore(tmp_session_factory, boot_id="before"))
    snapshots = [
        {k: v for k, v in snapshot.items() if not k.startswith("_")}
        for snapshot in subagent_task_snapshots([harness.manager])
    ]
    await recorder.observe(CHAT, [], snapshots, harness.listener.monitor_snapshots(CHAT))
    [row] = await SqliteBackgroundTaskStore(tmp_session_factory, boot_id="after").reconcile()
    # The card and the Tasks row find it by the parent's task call.
    assert (row.kind, row.tool_call_id, row.label, row.monitored) == ("subagent", "task-call", "Do the work", True)
    release.set()


async def test_the_user_can_send_a_running_child_to_the_background(tmp_path):
    release = asyncio.Event()

    async def child(messages, info):
        await release.wait()
        return ModelResponse(parts=[TextPart("child finished")])

    harness = Harness(tmp_path, child)
    running = asyncio.create_task(harness.run())
    task_id = await harness.child_started()
    while foreground.request_background(CHAT, task_id) is None:
        await asyncio.sleep(0.01)
    (result,) = await running
    assert "continues in the background" in result
    assert foreground.request_background("another-chat", task_id) is None
    release.set()


async def test_stopping_a_foreground_child_tells_the_parent_the_user_stopped_it(tmp_path):
    async def child(messages, info):
        await asyncio.Event().wait()

    harness = Harness(tmp_path, child)
    running = asyncio.create_task(harness.run())
    task_id = await harness.child_started()
    while task_id not in harness.manager.tasks:
        await asyncio.sleep(0.01)
    await harness.manager.hard_cancel(task_id)
    assert await running == [STOPPED_BY_USER]


async def test_a_child_question_ends_the_wait_and_the_parent_answers(tmp_path):
    asked = []

    def child(messages, info):
        if not any(isinstance(m, ModelResponse) for m in messages):
            return ModelResponse(parts=[ToolCallPart(
                "ask_parent", {"question": "Which branch?"}, tool_call_id="ask"
            )])
        asked.extend(_returns(messages))
        return ModelResponse(parts=[TextPart(f"used {asked[-1]}")])

    def answer(result):
        if "asks: Which branch?" in result:
            task_id = result.split()[1]
            return ToolCallPart(
                "answer_subagent", {"task_id": task_id, "answer": "main"}, tool_call_id="answer"
            )
        return None

    harness = Harness(tmp_path, child, after_task=answer)
    results = await harness.run()
    task_id = next(iter(harness.manager.handles))
    assert results[0].startswith(f"Subagent {task_id} asks: Which branch?")
    assert results[1] == f"Answer sent to task '{task_id}'"
    while task_id in harness.manager.tasks:
        await asyncio.sleep(0.01)
    assert asked == ["main"]
    await harness.observe()
    assert [w.event for w in harness.deliveries] == ["exit"], (
        "The question already reached the parent through its task call"
    )
    assert harness.deliveries[0].payload["result"] == "used main"


async def test_a_later_question_wakes_the_parent_once_and_keeps_watching(tmp_path, short_wait):
    release = asyncio.Event()
    answered = asyncio.Event()

    async def child(messages, info):
        if not any(isinstance(m, ModelResponse) for m in messages):
            await release.wait()
            return ModelResponse(parts=[ToolCallPart(
                "ask_parent", {"question": "Overwrite it?"}, tool_call_id="ask"
            )])
        answered.set()
        return ModelResponse(parts=[TextPart("done")])

    harness = Harness(tmp_path, child)
    (result,) = await harness.run()
    assert "continues in the background" in result
    task_id = next(iter(harness.manager.handles))
    release.set()
    while harness.only_handle().pending_question is None:
        await asyncio.sleep(0.01)
    await harness.observe()
    await harness.observe()
    (wakeup,) = harness.deliveries
    assert (wakeup.event, wakeup.payload["question"]) == ("question", "Overwrite it?")
    assert "<question>Overwrite it?</question>" in wakeup.prompt
    assert harness.listener.is_monitoring(CHAT, task_id, harness.manager)

    harness.manager.get_answer_future(task_id).set_result("yes")
    await answered.wait()
    while task_id in harness.manager.tasks:
        await asyncio.sleep(0.01)
    await harness.observe()
    assert [w.event for w in harness.deliveries] == ["question", "exit"]


async def test_without_task_notifications_the_parent_waits_for_the_result(tmp_path, short_wait):
    async def child(messages, info):
        if not any(isinstance(m, ModelResponse) for m in messages):
            await asyncio.sleep(0.6)
            return ModelResponse(parts=[ToolCallPart(
                "ask_parent", {"question": "Anything else?"}, tool_call_id="ask"
            )])
        return ModelResponse(parts=[TextPart(f"finished after: {_returns(messages)[-1]}")])

    harness = Harness(tmp_path, child, listener=False)
    assert await harness.run() == [f"finished after: {PARENT_UNAVAILABLE_ANSWER}"], (
        "Nobody could be told about a handed-off child or answer its question"
    )


async def test_a_child_recovers_its_connection_inside_the_task_call(tmp_path, monkeypatch):
    import httpx

    events = []

    async def publish(event_type, payload):
        events.append(payload)

    monkeypatch.setattr(
        "local_runtime.harness.capabilities.subagent.events.publish_turn_event", publish
    )
    calls = 0

    async def child(messages, info):
        nonlocal calls
        calls += 1
        if calls == 1:
            raise httpx.ReadTimeout("temporary connection failure")
        return ModelResponse(parts=[TextPart("child recovered")])

    harness = Harness(tmp_path, child, listener=False)
    assert await harness.run() == ["child recovered"]
    assert calls == 2
    task_id = next(iter(harness.manager.handles))
    assert next(e["task_id"] for e in events if e["kind"] == "task_started") == task_id
    assert sum(e["kind"] == "task_completed" for e in events) == 1
    assert not any(e["kind"] == "task_error" for e in events)


async def test_cancelling_the_parent_cancels_its_foreground_child(tmp_path):
    started, stopped = asyncio.Event(), asyncio.Event()

    async def child(messages, info):
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            stopped.set()

    harness = Harness(tmp_path, child)
    running = asyncio.create_task(harness.run())
    # Cancelled before its body starts, a child never runs its finally block.
    await asyncio.wait_for(started.wait(), 5)
    running.cancel()
    await asyncio.gather(running, return_exceptions=True)
    await asyncio.wait_for(stopped.wait(), 5)
    assert getattr(harness.only_handle().status, "value", None) == "cancelled"
    assert harness.listener.list_active(CHAT) == []


def _approval_agent(tmp_path, child, parent, deps_holder):
    from pydantic_ai import DeferredToolRequests

    builder = HarnessCapabilityBuilder(CapabilityBuildContext(
        mode="plan", workspace_root=tmp_path, subagent_model=FunctionModel(child),
    ))
    builder.add_subagents()
    capability = next(c for c in builder.capabilities if isinstance(c, RuntimeSubAgentCapability))
    agent = Agent(
        FunctionModel(parent), capabilities=builder.capabilities,
        output_type=[str, DeferredToolRequests],
    )

    @agent.tool_plain(requires_approval=True)
    def deploy() -> str:
        return "deployed"

    return agent, capability


async def test_a_handed_off_child_outlives_an_approval_pause_and_the_turn(tmp_path, short_wait):
    from local_runtime.harness.capabilities.subagent.ownership import own_turn_subagents
    from pydantic_ai import DeferredToolRequests

    finish = asyncio.Event()

    async def child(messages, info):
        await finish.wait()
        return ModelResponse(parts=[TextPart("child finished")])

    def parent(messages, info):
        returned = [p.tool_name for m in messages for p in m.parts if isinstance(p, ToolReturnPart)]
        if not returned:
            return ModelResponse(parts=[ToolCallPart(
                "subagent", {"description": "Wait", "prompt": "Wait", "subagent_type": "general-purpose"}
            )])
        return ModelResponse(parts=[ToolCallPart("deploy", {}, tool_call_id="deploy")])

    agent, capability = _approval_agent(tmp_path, child, parent, None)
    deliveries = []

    async def deliver(wakeup):
        deliveries.append(wakeup)
        return True

    listener = BackgroundTaskListener(deliver)
    deps = HarnessDeps(
        backend=build_backend(tmp_path), chat_id=CHAT, task_listener=listener,
        task_managers=(capability.task_manager,),
    )
    async with own_turn_subagents():
        paused = await asyncio.wait_for(agent.run("Delegate", deps=deps), 5)
        assert isinstance(paused.output, DeferredToolRequests)
    (task_id,) = capability.task_manager.handles
    assert task_id in capability.task_manager.tasks, "Neither the pause nor the turn's end stops it"
    finish.set()
    while task_id in capability.task_manager.tasks:
        await asyncio.sleep(0.01)
    from local_runtime.harness.task_listener import subagent_task_snapshots

    await listener.observe(CHAT, deps.backend, subagent_task_snapshots([capability.task_manager]))
    assert [(w.event, w.payload["result"]) for w in deliveries] == [("exit", "child finished")]


async def test_a_rebuilt_parent_answers_a_handed_off_child_after_approval(tmp_path):
    from local_runtime.harness.capabilities.subagent.ownership import own_turn_subagents
    from pydantic_ai import DeferredToolRequests, DeferredToolResults

    def child(messages, info):
        answers = _returns(messages)
        if not answers:
            return ModelResponse(parts=[ToolCallPart("ask_parent", {"question": "Which file?"})])
        return ModelResponse(parts=[TextPart(f"read {answers[-1]}")])

    replies = {}

    def parent(messages, info):
        results = {
            p.tool_name: str(p.content) for m in messages for p in m.parts
            if isinstance(p, ToolReturnPart)
        }
        if "subagent" not in results:
            return ModelResponse(parts=[ToolCallPart(
                "subagent", {"description": "Read the file the parent names", "prompt": "Read the file the parent names", "subagent_type": "general-purpose"}
            )])
        if "deploy" not in results:
            return ModelResponse(parts=[ToolCallPart("deploy", {}, tool_call_id="deploy")])
        if "answer_subagent" not in results:
            task_id = results["subagent"].split()[1]
            return ModelResponse(parts=[ToolCallPart(
                "answer_subagent", {"task_id": task_id, "answer": "README"}
            )])
        replies.update(results)
        return ModelResponse(parts=[TextPart("parent finished")])

    deliveries = []

    async def deliver(wakeup):
        deliveries.append(wakeup)
        return True

    listener = BackgroundTaskListener(deliver)
    async with own_turn_subagents():
        before, capability = _approval_agent(tmp_path, child, parent, None)
        deps = HarnessDeps(
            backend=build_backend(tmp_path), chat_id=CHAT, task_listener=listener,
            task_managers=(capability.task_manager,),
        )
        paused = await asyncio.wait_for(before.run("Delegate", deps=deps), 5)
        assert isinstance(paused.output, DeferredToolRequests)
        # A workspace refresh during the approval wait rebuilds the agent.
        after, _ = _approval_agent(tmp_path, child, parent, None)
        result = await asyncio.wait_for(after.run(
            message_history=paused.all_messages(),
            deferred_tool_results=DeferredToolResults(approvals={"deploy": True}),
            deps=deps,
        ), 5)
        assert result.output == "parent finished"
        (task_id,) = capability.task_manager.handles
        assert replies["subagent"].startswith(f"Subagent {task_id} asks: Which file?")
        assert replies["answer_subagent"] == f"Answer sent to task '{task_id}'"
        handle = capability.task_manager.get_handle(task_id)
        while handle.completed_at is None:
            await asyncio.sleep(0.01)
    assert handle.result == "read README"


async def test_finishing_parent_answers_its_children_but_not_handed_off_ones():
    from local_runtime.harness.capabilities.subagent.ownership import SubAgentChildren
    from subagents_pydantic_ai.message_bus import TaskManager
    from subagents_pydantic_ai.types import TaskHandle, TaskStatus

    manager = TaskManager()
    children = SubAgentChildren()
    for task_id in ("owned", "handed-off"):
        handle = TaskHandle(task_id=task_id, subagent_name="general-purpose", description=task_id)
        handle.status = TaskStatus.RUNNING
        manager.handles[task_id] = handle
        children.track(asyncio.create_task(asyncio.sleep(30)), manager, task_id)
    children.detach("handed-off")
    asks = {
        task_id: asyncio.create_task(children.ask(manager, task_id, "Which file?"))
        for task_id in ("owned", "handed-off")
    }
    while any(manager.get_answer_future(task_id) is None for task_id in asks):
        await asyncio.sleep(0)
    children.finish_parent()
    assert await asks["owned"] == PARENT_UNAVAILABLE_ANSWER
    assert not asks["handed-off"].done(), "A handed-off child waits for the parent's answer"
    manager.get_answer_future("handed-off").set_result("README")
    assert await asks["handed-off"] == "README"
    await children.cancel()
