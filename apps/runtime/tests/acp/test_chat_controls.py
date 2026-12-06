"""External-agent chat controls: permissions, Plan mode, Cairnly's sub-agent, launch guidance."""

from __future__ import annotations

import asyncio
import json
import sys

import pytest
from local_runtime.acp import AcpHarnessConfig
from local_runtime.harness.tools.approval import resolve_approval
from local_runtime.schemas.common import ComposerPreferences
from tests.acp.test_chat_flow import bound_session, reply, run
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage


@pytest.mark.asyncio
async def test_an_agent_with_a_system_prompt_flag_is_launched_with_the_guidance(
    served_bridge, tmp_path
):
    manager, create, _ = served_bridge
    chat = await create("prompted")
    launched = reply(await run(manager, chat.chat_id, "system-prompt"))
    assert launched.startswith("You are running inside Cairnly")
    assert "- release-notes:" not in launched
    # The prompt carries the user's words only.
    assert reply(await run(manager, chat.chat_id, "hello")) == "Echo: hello"
    session = bound_session(await manager.store.get_chat_by_id(chat.chat_id), "prompted")

    # Changed guidance restarts the agent, which loads the bound session.
    skill = tmp_path / "project" / ".cairnly" / "skills" / "release-notes"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: release-notes\ndescription: Use it.\n---\nSteps.\n")
    await manager.chat_agents.close(chat.chat_id)
    relaunched = reply(await run(manager, chat.chat_id, "system-prompt"))
    assert "- release-notes: Use it." in relaunched
    assert reply(await run(manager, chat.chat_id, "hello again")) == "Echo: hello again"
    chat = await manager.store.get_chat_by_id(chat.chat_id)
    assert bound_session(chat, "prompted") == session


@pytest.mark.asyncio
async def test_a_qodercli_command_takes_the_guidance_as_a_system_prompt(tmp_path):
    from local_runtime.acp.registry import HarnessRegistry

    qodercli = tmp_path / "qodercli"
    qodercli.write_text("#!/bin/sh\n")
    qodercli.chmod(0o755)
    registry = HarnessRegistry(
        {
            "mine": AcpHarnessConfig(name="mine", command=str(qodercli), args=("--acp",)),
            "other": AcpHarnessConfig(name="other", command=sys.executable),
        }
    )
    assert registry.resolve("mine", cwd=tmp_path).system_prompt_arg == "--append-system-prompt"
    assert registry.resolve("other", cwd=tmp_path).system_prompt_arg is None


@pytest.mark.asyncio
async def test_an_agent_delegates_to_cairnlys_subagent_on_cairnlys_model(served_bridge, monkeypatch):
    from types import SimpleNamespace

    from local_runtime.acp.cairnly_subagent import CairnlySubAgent
    from pydantic_ai.messages import ModelResponse, TextPart
    from pydantic_ai.models.function import FunctionModel

    manager, create, _ = served_bridge
    asked: list[str] = []

    def cairnly_model(messages, info):
        asked.append(messages[0].parts[-1].content)
        return ModelResponse(parts=[TextPart("The config lives in settings.toml.")])

    async def built(self):
        # The chat's Cairnly runtime, without a provider: what the child runs on.
        self._model = FunctionModel(cairnly_model)
        self._backend = SimpleNamespace(root_dir="/project")
        self._permissions = None
        self._capabilities = []
        self._harness_mode = "edit"
        self._context_window = None
        self._compact_threshold = 0.8

    monkeypatch.setattr(CairnlySubAgent, "_ensure_built", built)
    chat = await create()
    request = {
        "tool": "subagent",
        "arguments": {"description": "Find the config", "prompt": "Where is the config?"},
    }
    events = await run(manager, chat.chat_id, "cairnly-card " + json.dumps(request))
    assert reply(events) == "The config lives in settings.toml."
    assert "Where is the config?" in asked[0]
    # The agent's card is drawn as Cairnly's subagent call, and the child reports into it.
    card = [event for event in events if event["type"] == "tool_call"][-1]
    assert card["name"] == "subagent"
    activity = [event for event in events if event["type"] == "sub_agent_event"]
    assert {event["kind"] for event in activity} >= {"task_started", "task_completed"}
    assert {event["parent_tool_call_id"] for event in activity} == {card["call_id"]}


@pytest.mark.asyncio
async def test_a_cairnly_subagent_past_its_time_is_stopped_and_says_so(served_bridge, monkeypatch):
    from types import SimpleNamespace

    import local_runtime.acp.external_tools as acp_external
    from local_runtime.acp.cairnly_subagent import CairnlySubAgent
    from pydantic_ai.models.function import FunctionModel

    manager, create, _ = served_bridge
    stopped = asyncio.Event()

    async def slow_model(messages, info):
        try:
            await asyncio.sleep(60)
        finally:
            stopped.set()

    async def built(self):
        self._model = FunctionModel(slow_model)
        self._backend = SimpleNamespace(root_dir="/project")
        self._permissions, self._capabilities, self._harness_mode = None, [], "edit"
        self._context_window, self._compact_threshold = None, 0.8

    monkeypatch.setattr(CairnlySubAgent, "_ensure_built", built)
    monkeypatch.setattr(acp_external, "SUBAGENT_TIME_LIMIT_SECONDS", 1)
    chat = await create()
    request = {"tool": "subagent", "arguments": {"description": "Slow", "prompt": "Take forever."}}
    answer = reply(await run(manager, chat.chat_id, "cairnly-card " + json.dumps(request)))
    # The agent gets an answer inside its own tool timeout, and the child is stopped.
    assert answer.startswith("Stopped: Cairnly's sub-agent did not finish within")
    await asyncio.wait_for(stopped.wait(), 5)


async def run_answering(manager, chat_id, text, decide):
    """A turn whose approval requests ``decide`` answers; the requests it saw."""
    asked = []
    async with asyncio.timeout(15):
        async for event in manager.run_prompt(chat_id, prompt=text):
            if event["type"] == "approval_request":
                call = event["tool_calls"][0]
                asked.append(call)
                resolve_approval(
                    event["request_id"],
                    ApprovalResponseMessage.model_validate(
                        {
                            "request_id": event["request_id"],
                            "decisions": {call["tool_call_id"]: decide(call)},
                        }
                    ),
                )
    return asked


@pytest.mark.asyncio
async def test_a_command_allowed_for_the_chat_is_not_asked_again(world):
    manager, create, _ = world
    chat = await create()
    asked = await run_answering(
        manager,
        chat.chat_id,
        "run-command git status",
        lambda call: {
            "approved": True,
            "persist": True,
            "pattern": call["persist_options"][0]["pattern"],
        },
    )
    assert asked[0]["persist_scope"] == "chat"
    assert asked[0]["persist_options"][0]["label"] == "git commands"
    # Another git command runs without asking, and once, not as the agent's own rule.
    assert await run_answering(manager, chat.chat_id, "run-command git log", lambda call: {}) == []
    outcome = json.loads(reply(await run(manager, chat.chat_id, "run-command git diff")))
    assert outcome["outcome"] == {"outcome": "selected", "optionId": "once"}
    # A chained command is more than git: it asks, and offers nothing to remember.
    asked = await run_answering(
        manager,
        chat.chat_id,
        "run-command git status && rm -rf build",
        lambda call: {"approved": False},
    )
    assert asked[0]["persist_scope"] == "none" and asked[0]["persist_options"] == []
    # Other programs still ask.
    asked = await run_answering(
        manager, chat.chat_id, "run-command npm test", lambda call: {"approved": False}
    )
    assert asked[0]["persist_options"][0]["label"] == "npm commands"


@pytest.mark.asyncio
async def test_cairnlys_plan_mode_is_the_agents_plan_mode_until_the_agent_leaves_it(world):
    manager, create, _ = world
    config = manager.harnesses._configs["qoder"]
    manager.harnesses._configs["qoder"] = config.model_copy(update={"env": {"ACP_TEST_MODES": "1"}})
    chat = await create()
    assert reply(await run(manager, chat.chat_id, "mode")) == "default"
    # Cairnly's Plan mode, picked in the composer: the agent plans on the next turn.
    await manager.chat_repository.update_chat(
        chat.chat_id,
        composer_preferences=ComposerPreferences(
            harness_id="qoder", mode="plan", harness_options={"mode": "default"}
        ),
    )
    assert reply(await run(manager, chat.chat_id, "mode")) == "plan"
    # The agent leaves plan mode itself (its plan was accepted): the chat follows,
    # so the next turn does not put it back.
    assert reply(await run(manager, chat.chat_id, "exit-plan")) == "planned"
    stored = await manager.chat_repository.get_chat(chat.chat_id)
    prefs = stored.metadata["composer_preferences"]
    assert prefs["mode"] == "edit" and prefs["harness_options"]["mode"] == "default"
    assert reply(await run(manager, chat.chat_id, "mode")) == "default"
