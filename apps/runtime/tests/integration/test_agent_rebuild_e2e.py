"""When does a chat's agent actually rebuild? End to end, counting real builds.

Runs through the production session manager and the real ``ChatRuntimeBuilder``
(see ``test_parallel_chat_admission``): real turn streaming, real JSONL
persistence, the real PATCH handler for composer saves, the real workspace
refresh for AGENTS.md / mcp.json edits, and a real stdio MCP server that is
killed and healed. Only hosted authentication, the model's replies and default
MCP discovery are substituted.

Every scenario changes *stored* state and then just sends the next prompt — the
turn-start check is the thing under test, so nothing here calls an invalidate
method — and asserts how many times the builder ran and what the model saw.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import textwrap
import time
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import psutil
import pytest
from local_runtime.chat.agent import ChatAgent
from local_runtime.chat.http_router import update_chat
from local_runtime.chat.runtime_builder import ChatRuntimeBuilder
from local_runtime.chat.sessions import SessionManager
from local_runtime.llm.schemas import (
    LlmModelCreateRequest,
    LlmProviderCreateRequest,
    LlmProviderUpdateRequest,
)
from local_runtime.plugins.api import CHATS
from local_runtime.schemas.chat import ChatUpdateRequest
from local_runtime.schemas.common import ComposerPreferences
from local_runtime.workspace.watch import ConfigChangeKind
from pydantic_ai.models.function import DeltaToolCall
from pydantic_ai.toolsets import FunctionToolset

from tests.integration.conftest import SeededStore
from tests.integration.test_parallel_chat_admission import (  # noqa: F401  (fixture)
    _assert_completed,
    _latest_prompt,
    _run,
    _seed_chats,
    _use_model,
    admission_manager,
)

pytestmark = pytest.mark.concurrency

CHAT = "rebuild-chat"
WORKSPACE = "rebuild-ws"
# Levels outside pydantic-ai's unified set (``max``, ``ultra``) are sent as the
# provider-specific ``openai_reasoning_effort``, which reaches the model verbatim
# (the unified ``thinking`` setting is resolved against the model profile and
# would not show up for a stub model).
BASE_PREFS = {"mode": "dangerous-edit", "llm_id": "test-model"}


@dataclass
class _Seen:
    """What the model saw on one request."""

    prompt: str
    settings: dict[str, Any]
    tools: set[str]
    instructions: str


@dataclass
class _Rig:
    manager: SessionManager
    builds: list[str] = field(default_factory=list)
    seen: list[_Seen] = field(default_factory=list)
    workspace_root: Path = Path()
    # The model function is baked into the agent when it is built, and not
    # rebuilding the agent is the point — so its behaviour is steered through
    # this state rather than by swapping the model between turns.
    call_tool_on: str | None = None  # prompt on which the model calls probe_ping
    todos_on: str | None = None  # prompt on which the model calls write_todos
    hold: asyncio.Event | None = None  # a turn parks here until it is set
    entered: asyncio.Event = field(default_factory=asyncio.Event)

    async def turn(self, prompt: str) -> list[dict]:
        events = await _run(self.manager, CHAT, prompt)
        _assert_completed(events)
        return events

    async def save(self, **overrides: Any) -> None:
        """A composer save, through the real PATCH handler."""
        prefs = ComposerPreferences(**{**BASE_PREFS, **overrides})
        await update_chat(
            WORKSPACE,
            self.manager.chat_repository,
            self.manager,
            CHAT,
            ChatUpdateRequest(composer_preferences=prefs),
        )

    @property
    def workspace(self) -> Any:
        return self.manager.workspace_registry._cache[WORKSPACE].workspace

    @property
    def agent(self) -> ChatAgent:
        agent = self.manager.chat_agents.get(CHAT)
        assert agent is not None
        return agent

    def sign_in_as(self, user_id: str | None) -> None:
        self.manager.auth.get_authenticated_user.return_value = (
            {"id": user_id, "email": f"{user_id}@example.com"} if user_id else None
        )


@pytest.fixture(autouse=True)
def _isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """User hooks live in ~/.cairnly/hooks.json; never read (or run) the developer's."""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))


@pytest.fixture
async def rig(
    admission_manager: SessionManager,  # noqa: F811
    seeded: SeededStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> _Rig:
    rig = _Rig(manager=admission_manager)

    original_build = ChatRuntimeBuilder.build

    async def counted_build(self: ChatRuntimeBuilder, *args: Any, **kwargs: Any) -> Any:
        rig.builds.append(self._chat_id)
        return await original_build(self, *args, **kwargs)

    monkeypatch.setattr(ChatRuntimeBuilder, "build", counted_build)

    async def respond(messages, info):
        prompt = _latest_prompt(messages)
        tools = {tool.name for tool in info.function_tools}
        rig.seen.append(
            _Seen(
                prompt=prompt,
                settings=dict(info.model_settings or {}),
                tools=tools,
                instructions=info.instructions or "",
            )
        )
        if rig.hold is not None:
            rig.entered.set()
            await rig.hold.wait()
        probe = next((name for name in tools if "probe_ping" in name), None)
        # Only the latest request: earlier turns' history holds old tool results.
        returned = any(
            getattr(part, "part_kind", "") == "tool-return"
            for part in getattr(messages[-1], "parts", [])
        )
        if probe and prompt == rig.call_tool_on and not returned:
            yield {0: DeltaToolCall(name=probe, json_args="{}")}
        elif prompt == rig.todos_on and not returned:
            todo = {"content": "Ship it", "status": "pending", "active_form": "Shipping it"}
            yield {0: DeltaToolCall(name="write_todos", json_args=json.dumps({"todos": [todo]}))}
        else:
            yield f"answer to {prompt}"

    _use_model(admission_manager, monkeypatch, respond)
    await _seed_chats(seeded, tmp_path, [CHAT], [WORKSPACE])
    rig.workspace_root = tmp_path / WORKSPACE
    rig.sign_in_as("u1")
    await rig.save()  # the chat starts on BASE_PREFS
    return rig


async def test_an_untouched_chat_builds_once_however_many_turns(rig: _Rig) -> None:
    for i in range(4):
        await rig.turn(f"turn {i}")

    assert len(rig.builds) == 1
    assert [s.prompt for s in rig.seen] == [f"turn {i}" for i in range(4)]


async def test_resaving_the_same_preferences_does_not_rebuild(rig: _Rig) -> None:
    await rig.turn("first")
    await rig.save()
    await rig.save()
    await rig.turn("second")

    assert len(rig.builds) == 1


async def test_thinking_level_applies_to_the_next_request_without_a_rebuild(rig: _Rig) -> None:
    await rig.save(thinking_level="max")
    await rig.turn("warm up")
    warm_agent = rig.agent._agent

    await rig.save(thinking_level="ultra")
    await rig.turn("think harder")

    assert len(rig.builds) == 1
    assert rig.agent._agent is warm_agent
    assert rig.seen[0].settings.get("openai_reasoning_effort") == "max"
    assert rig.seen[1].settings.get("openai_reasoning_effort") == "ultra"
    # What a crash-recovery checkpoint would record follows the stored chat.
    assert rig.agent._composer_prefs.thinking_level == "ultra"


async def test_a_mode_change_rebuilds_and_changes_the_tools(rig: _Rig) -> None:
    await rig.turn("write freely")
    await rig.save(mode="plan")
    await rig.turn("now plan")

    assert len(rig.builds) == 2
    assert rig.seen[0].tools != rig.seen[1].tools


async def test_switching_models_still_rebuilds(rig: _Rig) -> None:
    await rig.turn("on model a")
    await rig.save(llm_id="test-model-b")
    await rig.turn("on model b")

    assert len(rig.builds) == 2


async def test_a_composer_save_during_a_turn_waits_for_the_turn_to_end(rig: _Rig) -> None:
    rig.hold = asyncio.Event()
    running = asyncio.create_task(rig.turn("long turn"))
    await asyncio.wait_for(rig.entered.wait(), 30)
    running_agent = rig.agent._agent

    await rig.save(mode="plan")  # arrives mid-turn

    assert rig.agent._agent is running_agent, "the running turn keeps its agent"
    rig.hold.set()
    await asyncio.wait_for(running, 30)
    assert len(rig.builds) == 1

    rig.hold = None
    await rig.turn("after")
    assert len(rig.builds) == 2


@pytest.mark.parametrize(
    ("first", "second", "rebuilds"),
    [
        ("u1", "u1", 1),  # a token refresh for the same user
        ("u1", "u2", 2),  # account switch (arrives as a bare sign-in)
        ("u1", None, 2),  # sign-out
        (None, "u1", 2),  # signed-out chat, then sign-in
    ],
    ids=["same-user", "account-switch", "sign-out", "sign-in"],
)
async def test_only_a_different_signed_in_user_rebuilds(
    rig: _Rig, first: str | None, second: str | None, rebuilds: int
) -> None:
    rig.sign_in_as(first)
    await rig.turn("as first user")

    rig.sign_in_as(second)
    await rig.turn("as second user")

    assert len(rig.builds) == rebuilds


async def test_an_agents_md_edit_rebuilds_and_the_model_reads_the_new_text(rig: _Rig) -> None:
    agents_md = rig.workspace_root / "AGENTS.md"
    agents_md.write_text("Always use pnpm.")
    await rig.turn("before the edit")
    assert "Always use pnpm." in rig.seen[0].instructions

    agents_md.write_text("Always use npm.")
    assert await rig.workspace.refresh(frozenset({ConfigChangeKind.context})) is True
    await rig.turn("after the edit")

    assert len(rig.builds) == 2
    assert "Always use npm." in rig.seen[1].instructions
    assert "Always use pnpm." not in rig.seen[1].instructions


async def test_what_differs_per_chat_reaches_the_model_after_the_skills_list(
    rig: _Rig, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Pinned through the real builder: the skills list is the same for every
    chat in the workspace and the tail (environment, AGENTS.md) is not, so the
    tail goes after it, or a new chat can't reuse the cached prefix."""
    from local_runtime.workspace.capabilities import CapabilityRegistry

    skills = rig.workspace_root / ".agents" / "skills"
    # The rig finds no skills (it keeps the runner's own out); find this one.
    monkeypatch.setattr(CapabilityRegistry, "_resolve_directories", lambda self: [skills.resolve()])
    skill = skills / "release-notes" / "SKILL.md"
    skill.parent.mkdir(parents=True)
    skill.write_text("---\nname: release-notes\ndescription: Draft release notes.\n---\nSteps.\n")
    (rig.workspace_root / "AGENTS.md").write_text("Always use pnpm.")
    await rig.turn("hello")

    instructions = rig.seen[0].instructions
    assert instructions.index("release-notes") < instructions.index("## Environment")
    assert instructions.index("release-notes") < instructions.index("Always use pnpm.")


async def test_an_unchanged_agents_md_refresh_does_not_rebuild(rig: _Rig) -> None:
    (rig.workspace_root / "AGENTS.md").write_text("Stable instructions.")
    await rig.turn("one")

    assert await rig.workspace.refresh(frozenset({ConfigChangeKind.context})) is False
    await rig.turn("two")

    assert len(rig.builds) == 1


async def test_a_new_active_plan_rebuilds(rig: _Rig, seeded: SeededStore) -> None:
    from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore

    await rig.turn("no plan yet")
    plans = ChatPlanFileStore(seeded.meta_store.data_root)
    plan = plans.write(
        workspace_id=WORKSPACE, chat_id=CHAT, name="Add login", content="1. Add the form."
    )
    seeded.meta_store.set_active_plan(workspace_id=WORKSPACE, chat_id=CHAT, slug=plan.slug)

    await rig.turn("with a plan")

    assert len(rig.builds) == 2
    assert "1. Add the form." in rig.seen[1].instructions

    # The bound plan edited in place (same slug): the prompt carries its text.
    plans.write(
        workspace_id=WORKSPACE, chat_id=CHAT, name="Add login", content="1. Add the form.\n2. Add tests."
    )
    await rig.turn("plan edited")

    assert len(rig.builds) == 3
    assert "2. Add tests." in rig.seen[2].instructions


_PLUGIN_MODULE = """
from dataclasses import dataclass
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.toolsets import FunctionToolset

@dataclass
class Probe(AbstractCapability):
    tool: str = "probe_ping"

    def get_instructions(self):
        return "PLUGIN INSTRUCTIONS"

    def get_toolset(self):
        async def ping() -> str:
            return "pong from the plugin"
        toolset = FunctionToolset()
        toolset.add_function(ping, name=self.tool)
        return toolset

@dataclass
class Clash(Probe):
    def __post_init__(self):
        self.id = "clash"
"""


async def test_a_plugin_added_mid_chat_reaches_the_model_and_runs(
    rig: _Rig, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "e2e_probe_plugin.py").write_text(_PLUGIN_MODULE)
    monkeypatch.syspath_prepend(str(tmp_path))
    config = rig.manager.settings.resolved_data_dir / "config.toml"
    config.parent.mkdir(parents=True, exist_ok=True)
    (rig.workspace_root / "AGENTS.md").write_text("Always use pnpm.")
    await rig.turn("before")

    config.write_text('[plugins]\ncapabilities = ["e2e_probe_plugin:Probe"]')
    rig.call_tool_on = "ping please"
    events = await rig.turn("ping please")

    assert len(rig.builds) == 2
    assert "pong from the plugin" in json.dumps(events, default=str)
    assert rig.seen[-1].tools - rig.seen[0].tools == {"probe_ping"}
    # Shared by every chat, so it comes before the per-chat tail (prompt cache).
    instructions = rig.seen[-1].instructions
    assert instructions.index("PLUGIN INSTRUCTIONS") < instructions.index("Always use pnpm.")

    await rig.turn("again")
    assert len(rig.builds) == 2

    config.unlink()
    await rig.turn("removed")
    assert len(rig.builds) == 3
    assert rig.seen[-1].tools == rig.seen[0].tools


async def _start_plugins(rig: _Rig, resources: AsyncExitStack) -> None:
    await rig.manager.plugins.start(resources, services={CHATS: rig.manager.chat_service})


async def test_the_todo_plugin_saves_the_list_to_the_chat(rig: _Rig) -> None:
    async with AsyncExitStack() as resources:
        await _start_plugins(rig, resources)
        rig.todos_on = "plan it"
        events = await rig.turn("plan it")

        assert "todo_state" in [event["type"] for event in events]
        chat = await rig.manager.store.get_chat_by_id(CHAT)
        assert [todo["content"] for todo in chat.extra["todos"]] == ["Ship it"]
        assert "then the todo list" in rig.seen[-1].instructions


async def test_a_chat_without_the_todo_plugin_is_not_told_about_a_list(rig: _Rig) -> None:
    config = rig.manager.settings.resolved_data_dir / "config.toml"
    config.parent.mkdir(parents=True, exist_ok=True)
    config.write_text('[plugins]\ndisabled = ["todo"]')
    async with AsyncExitStack() as resources:
        await _start_plugins(rig, resources)
        await rig.turn("hi")

    assert "write_todos" not in rig.seen[-1].tools
    assert "todo list" not in rig.seen[-1].instructions


async def test_broken_and_clashing_plugins_leave_the_chat_working(
    rig: _Rig, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "e2e_probe_plugin.py").write_text(_PLUGIN_MODULE)
    monkeypatch.syspath_prepend(str(tmp_path))
    config = rig.manager.settings.resolved_data_dir / "config.toml"
    config.parent.mkdir(parents=True, exist_ok=True)
    resources = AsyncExitStack()
    await _start_plugins(rig, resources)
    await rig.turn("before")

    config.write_text(
        "[plugins]\ncapabilities = ["
        '"no_such_package:Thing", "pydantic_ai_todo:TodoCapability",'
        '{ spec = "e2e_probe_plugin:Clash", options = { tool = "one" } },'
        '{ spec = "e2e_probe_plugin:Clash", options = { tool = "two" } }]'
    )
    await rig.turn("after")

    assert rig.seen[-1].tools - rig.seen[0].tools == {"one"}
    problems = rig.manager.plugins.status()["problems"]
    assert set(problems) == {
        "no_such_package:Thing", "pydantic_ai_todo:TodoCapability", "e2e_probe_plugin:Clash",
    }
    await resources.aclose()


# ── a real MCP server, killed and healed ─────────────────────────────────────

_PROBE_SERVER = textwrap.dedent(
    """
    from fastmcp import FastMCP

    mcp = FastMCP("probe")


    @mcp.tool
    def probe_ping() -> str:
        return "pong"


    mcp.run(show_banner=False)
    """
)


def _write_mcp_config(root: Path, servers: dict[str, dict[str, Any]]) -> None:
    (root / ".cairnly").mkdir(exist_ok=True)
    (root / ".cairnly" / "mcp.json").write_text(json.dumps({"mcpServers": servers}))


def _probe_entry(script: Path, **env: str) -> dict[str, Any]:
    return {"command": sys.executable, "args": [str(script)], "env": env}


def _probe_processes(script: Path) -> list[psutil.Process]:
    return [
        child
        for child in psutil.Process(os.getpid()).children(recursive=True)
        if script.name in " ".join(child.cmdline())
    ]


async def _open_workspace_with_probe(rig: _Rig) -> None:
    """What opening the chat does (warm the workspace, which starts its MCP
    servers), then wait for the probe to be connected.

    A server must finish its MCP handshake within the runtime's 5 s init
    limit, which a cold interpreter on a loaded CI box can miss; the pool's own
    heal then reconnects it, exactly as it does for a real server that was slow
    to start. Retrying that here keeps the test about rebuild behaviour rather
    than about process start-up time.
    """
    await rig.manager._warm_workspace(WORKSPACE)
    await _until_probe_connected(rig)


async def _until_probe_connected(rig: _Rig) -> None:
    for _ in range(8):
        if "probe" in rig.workspace.connected_aliases():
            return
        await rig.workspace.heal_mcp(force=True)
    pytest.fail("the probe MCP server never connected")


async def _call_probe(rig: _Rig, prompt: str) -> list[dict]:
    """A turn in which the model really calls the MCP tool and reads its result."""
    rig.call_tool_on = prompt
    return await rig.turn(prompt)


async def test_a_dropped_and_revived_mcp_server_keeps_the_agent_and_still_works(
    rig: _Rig, tmp_path: Path
) -> None:
    script = tmp_path / "probe_server.py"
    script.write_text(_PROBE_SERVER)
    _write_mcp_config(rig.workspace_root, {"probe": _probe_entry(script)})
    await _open_workspace_with_probe(rig)

    events = await _call_probe(rig, "use the probe")
    assert any("pong" in json.dumps(e) for e in events), "the real tool ran"
    assert len(rig.builds) == 1
    server_before = rig.agent._mcp_toolsets

    # The server process dies while the user is away; the health sweep revives
    # it on the SAME server object.
    (victim,) = _probe_processes(script)
    victim.kill()  # SIGKILL / TerminateProcess: no chance to say goodbye
    victim.wait(timeout=10)
    results = await rig.workspace.heal_mcp(force=True)
    assert results.get("probe") is True, results

    events = await _call_probe(rig, "use the probe after the restart")

    assert len(rig.builds) == 1, "a revived server must not rebuild the agent"
    assert rig.workspace.mcp_toolsets() == list(server_before)
    assert any("pong" in json.dumps(e) for e in events), "the revived session works"


async def test_a_reconfigured_mcp_server_rebuilds_and_a_removed_one_drops_its_tools(
    rig: _Rig, tmp_path: Path
) -> None:
    script = tmp_path / "probe_server.py"
    script.write_text(_PROBE_SERVER)
    _write_mcp_config(rig.workspace_root, {"probe": _probe_entry(script, MODE="one")})
    await _open_workspace_with_probe(rig)
    await _call_probe(rig, "first")
    assert len(rig.builds) == 1

    # Same alias, different environment: a fresh server object.
    _write_mcp_config(rig.workspace_root, {"probe": _probe_entry(script, MODE="two")})
    assert await rig.workspace.refresh(frozenset({ConfigChangeKind.mcp})) is True
    await _until_probe_connected(rig)
    await _call_probe(rig, "second")
    assert len(rig.builds) == 2
    assert any("probe_ping" in name for name in rig.seen[-1].tools)

    # Removing the server removes its tools from the next turn.
    _write_mcp_config(rig.workspace_root, {})
    assert await rig.workspace.refresh(frozenset({ConfigChangeKind.mcp})) is True
    await rig.turn("third")
    assert len(rig.builds) == 3
    assert not any("probe_ping" in name for name in rig.seen[-1].tools)


async def test_a_server_this_chat_disabled_never_rebuilds_it(rig: _Rig, tmp_path: Path) -> None:
    script = tmp_path / "probe_server.py"
    script.write_text(_PROBE_SERVER)
    _write_mcp_config(rig.workspace_root, {"probe": _probe_entry(script, MODE="one")})
    await _open_workspace_with_probe(rig)
    await rig.save(disabled_mcp_server_ids=["probe"])
    await rig.turn("without the probe")
    assert not any("probe_ping" in name for name in rig.seen[-1].tools)

    # The server is running in the workspace and is replaced by a new object —
    # the chat that switched it off neither sees nor rebuilds for it.
    before = rig.workspace.pool.get("probe")
    _write_mcp_config(rig.workspace_root, {"probe": _probe_entry(script, MODE="two")})
    assert await rig.workspace.refresh(frozenset({ConfigChangeKind.mcp})) is True
    await _until_probe_connected(rig)
    assert rig.workspace.pool.get("probe") is not before
    await rig.turn("still without it")

    assert len(rig.builds) == 1
    assert not any("probe_ping" in name for name in rig.seen[-1].tools)


# ── user hooks ───────────────────────────────────────────────────────────────


def _write_hooks(root: Path, command: str) -> None:
    (root / ".cairnly").mkdir(parents=True, exist_ok=True)
    (root / ".cairnly" / "hooks.json").write_text(
        json.dumps(
            {"hooks": {"PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": command}]}]}}
        )
    )


async def test_editing_user_hooks_rebuilds_and_rewriting_them_unchanged_does_not(rig: _Rig) -> None:
    _write_hooks(rig.workspace_root, "echo one")
    await rig.turn("with the first hook")
    assert [h.command for h in rig.agent._built_inputs.hooks] == ["echo one"]

    _write_hooks(rig.workspace_root, "echo one")  # saved again, same content
    await rig.turn("unchanged")
    assert len(rig.builds) == 1

    _write_hooks(rig.workspace_root, "echo two")
    await rig.turn("with the edited hook")

    assert len(rig.builds) == 2
    assert [h.command for h in rig.agent._built_inputs.hooks] == ["echo two"]


# ── the model's provider, through the real registry ──────────────────────────


async def _user_provider(rig: _Rig, monkeypatch: pytest.MonkeyPatch, api_key: str) -> tuple[str, str]:
    """A real user provider and model in the real registry (offline)."""
    registry = rig.manager.llm_registry
    monkeypatch.setattr(registry, "_pricing_map", AsyncMock(return_value=None))

    async def preset(kind):
        return registry._cached_provider_preset(kind)

    monkeypatch.setattr(registry, "_provider_preset", preset)
    created = await registry.create_provider(LlmProviderCreateRequest(kind="openai", api_key=api_key))
    await registry.add_model(created.id, LlmModelCreateRequest(model_name="coder"))
    return created.id, f"{created.id}:coder"


async def test_a_provider_edit_rebuilds_only_the_chats_on_that_provider(
    rig: _Rig, monkeypatch: pytest.MonkeyPatch
) -> None:
    registry = rig.manager.llm_registry
    mine, my_model = await _user_provider(rig, monkeypatch, "key-1")
    other, _ = await _user_provider(rig, monkeypatch, "other-key")
    await rig.save(llm_id=my_model)
    await rig.turn("on my provider")
    registry._http_client(mine)  # a real build opens the provider's shared client
    assert len(rig.builds) == 1

    # Somebody else's provider: nothing to do with this chat.
    await registry.update_provider(other, LlmProviderUpdateRequest(api_key="rotated"))
    await rig.turn("after an unrelated edit")
    assert len(rig.builds) == 1

    # This chat's key changes: the built model still carries the old key and a
    # client that the edit just closed.
    await registry.update_provider(mine, LlmProviderUpdateRequest(api_key="key-2"))
    await rig.turn("after my key changed")
    assert len(rig.builds) == 2

    # Saving the same key again still closes the client the new build opened.
    registry._http_client(mine)
    await registry.update_provider(mine, LlmProviderUpdateRequest(api_key="key-2"))
    await rig.turn("after saving it again")
    assert len(rig.builds) == 3


async def test_deleting_the_chats_model_rebuilds(rig: _Rig, monkeypatch: pytest.MonkeyPatch) -> None:
    registry = rig.manager.llm_registry
    provider, model = await _user_provider(rig, monkeypatch, "key-1")
    await rig.save(llm_id=model)
    await rig.turn("before")

    await registry.delete_model(provider, model)
    await rig.turn("after")

    assert len(rig.builds) == 2


async def test_a_registry_outage_never_forces_a_rebuild(
    rig: _Rig, monkeypatch: pytest.MonkeyPatch
) -> None:
    await rig.turn("before the outage")

    async def outage(*args: Any, **kwargs: Any) -> Any:
        raise RuntimeError("registry unavailable")

    monkeypatch.setattr(rig.manager.llm_registry, "build_fingerprint", outage)
    await rig.turn("during the outage")

    assert len(rig.builds) == 1


async def test_an_unknown_build_fingerprint_recovers_and_detects_later_provider_edits(
    rig: _Rig, monkeypatch: pytest.MonkeyPatch
) -> None:
    registry = rig.manager.llm_registry
    provider, model = await _user_provider(rig, monkeypatch, "key-1")
    await rig.save(llm_id=model)
    original = registry.build_fingerprint
    first_read = True

    async def initially_unknown(*args: Any, **kwargs: Any) -> str | None:
        nonlocal first_read
        if first_read:
            first_read = False
            return None
        return await original(*args, **kwargs)

    monkeypatch.setattr(registry, "build_fingerprint", initially_unknown)
    await rig.turn("build while the fingerprint is unavailable")
    assert rig.agent._built_inputs.model_fingerprint is None

    await rig.turn("the registry recovered")
    assert len(rig.builds) == 2
    await rig.turn("unchanged registry")
    assert len(rig.builds) == 2

    old_client = registry._http_client(provider)
    await registry.update_provider(provider, LlmProviderUpdateRequest(api_key="key-2"))
    assert old_client.is_closed
    await rig.turn("the provider changed")
    assert len(rig.builds) == 3


async def test_changed_inputs_on_an_overlapping_prompt_wait_for_the_current_turn(rig: _Rig) -> None:
    await rig.turn("warm agent")
    rig.hold = asyncio.Event()
    running = asyncio.create_task(rig.turn("long turn"))
    second: asyncio.Task | None = None
    try:
        await asyncio.wait_for(rig.entered.wait(), 10)
        (rig.workspace_root / "AGENTS.md").write_text("Use the new instructions.")
        await rig.workspace.refresh(frozenset({ConfigChangeKind.context}))
        second = asyncio.create_task(rig.turn("next admitted prompt"))
        # Admission must wait for the current turn, even when inputs changed.
        with pytest.raises(TimeoutError):
            await asyncio.wait_for(asyncio.shield(second), 0.2)
    finally:
        rig.hold.set()
        tasks = [running, *([second] if second is not None else [])]
        results = await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 10)

    assert not any(isinstance(result, BaseException) for result in results), results
    assert len(rig.builds) == 2
    assert "Use the new instructions." in rig.seen[-1].instructions


async def test_a_plan_read_error_prevents_a_turn_without_the_accepted_plan(
    rig: _Rig, seeded: SeededStore, monkeypatch: pytest.MonkeyPatch
) -> None:
    from local_runtime.persistence.chat.chat_plans import ChatPlanFileStore

    plans = ChatPlanFileStore(seeded.meta_store.data_root)
    plan = plans.write(
        workspace_id=WORKSPACE, chat_id=CHAT, name="Add login", content="Preserve the existing API."
    )
    seeded.meta_store.set_active_plan(workspace_id=WORKSPACE, chat_id=CHAT, slug=plan.slug)
    await rig.turn("implement this plan")
    assert "Preserve the existing API." in rig.seen[-1].instructions

    def unreadable(**_: Any) -> None:
        raise OSError("temporary plan read error")

    with monkeypatch.context() as patch:
        patch.setattr(rig.agent._runtime_builder, "_load_active_plan_content", unreadable)
        with pytest.raises(OSError, match="temporary plan read error"):
            await rig.turn("continue implementation")
    assert len(rig.seen) == 1, "a failed plan read must not send a request without the plan"

    await rig.turn("the plan is readable again")
    assert "Preserve the existing API." in rig.seen[-1].instructions


@pytest.mark.parametrize("recovers", [True, False], ids=["recovers", "still-unavailable"])
async def test_a_missing_default_mcp_server_is_retried_with_backoff(
    rig: _Rig, monkeypatch: pytest.MonkeyPatch, recovers: bool
) -> None:
    import time
    from types import SimpleNamespace

    from local_runtime.chat import agent as agent_module
    from local_runtime.chat import runtime_builder
    from local_runtime.mcp.defaults import RuntimeDefaultMCPServer
    from local_runtime.mcp.defaults_pool import DefaultsPoolManager
    from pydantic_ai.toolsets import FunctionToolset

    now = 100.0
    clock = SimpleNamespace(**vars(time))
    clock.monotonic = lambda: now
    monkeypatch.setattr(agent_module, "time", clock)
    monkeypatch.setattr(runtime_builder, "time", clock, raising=False)
    # The FunctionModel stays fixed in this retry scenario. A real request to
    # gateway.invalid can time out on one fingerprint read and finish on the
    # next, causing an unrelated model-input rebuild before the MCP deadline.
    monkeypatch.setattr(rig.manager.llm_registry, "_gateway_models", AsyncMock(return_value=[]))
    unavailable = True
    attempts = 0

    class Probe(FunctionToolset):
        async def __aenter__(self):
            nonlocal attempts
            attempts += 1
            if unavailable:
                raise OSError("default server temporarily unavailable")
            return await super().__aenter__()

    probe = Probe()

    @probe.tool_plain
    def probe_ping() -> str:
        return "pong"

    server = RuntimeDefaultMCPServer(
        server_id="retry-probe", display_name="Probe", description="Retry probe",
        url="http://unused.invalid/mcp", tool_prefix="retry", requires_authenticated_user=False,
    )
    pool = DefaultsPoolManager(servers=(server,))
    monkeypatch.setattr(RuntimeDefaultMCPServer, "build_server", lambda *args, **kwargs: probe)
    agent = await rig.manager._get_or_build_agent(CHAT)
    agent._runtime_builder._defaults_mcp = pool
    try:
        await rig.turn("default server unavailable at build")
        assert attempts == 1
        assert not any("probe_ping" in name for name in rig.seen[-1].tools)

        unavailable = not recovers
        now += 1
        await rig.turn("before the retry deadline")
        assert len(rig.builds) == 1
        assert attempts == 1

        now += agent_module._DEFAULT_MCP_RETRY_BASE_SECONDS
        events = await _call_probe(rig, "after the retry deadline")
        assert len(rig.builds) == 2
        if recovers:
            assert any("pong" in json.dumps(event) for event in events)
        else:
            assert attempts == 2
            assert not any("probe_ping" in name for name in rig.seen[-1].tools)

        await rig.turn("unchanged state after the retry")
        assert len(rig.builds) == 2
        if not recovers:
            assert attempts == 2, "an unavailable server must not be retried on every turn"
    finally:
        await pool.close()



# ── a second prompt arrives while a turn is streaming ────────────────────────


async def test_a_second_prompt_neither_rebuilds_under_the_running_turn_nor_runs_stale(
    rig: _Rig, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The input check runs before the turn lock is taken, so it can fire while
    # another turn streams. It must wait for that turn (a rebuild under it would
    # swap the agent mid-stream), and the prompt that waited must still run on
    # the rebuilt agent rather than the stale one.
    during_a_turn: list[bool] = []
    checked_during_turn = asyncio.Event()
    original = ChatAgent._check_inputs

    async def recording(self: ChatAgent, **kwargs: Any) -> None:
        during_a_turn.append(self._turn_lock.locked())
        if self._turn_lock.locked():
            checked_during_turn.set()
        await original(self, **kwargs)

    monkeypatch.setattr(ChatAgent, "_check_inputs", recording)

    rig.hold = asyncio.Event()
    first = asyncio.create_task(rig.turn("long turn"))
    await asyncio.wait_for(rig.entered.wait(), 30)
    running_agent = rig.agent._agent

    # Changed in storage without the PATCH handler's hint, so only the
    # turn-start check can notice.
    await rig.manager.chat_repository.update_chat(
        CHAT, composer_preferences=ComposerPreferences(**{**BASE_PREFS, "mode": "plan"})
    )
    second = asyncio.create_task(rig.turn("second prompt"))
    try:
        await asyncio.wait_for(checked_during_turn.wait(), 30)
        assert True in during_a_turn, "the second prompt reached the check while the first streamed"
        assert rig.agent._agent is running_agent, "not swapped under the running turn"
        assert rig.agent._invalidated is False
        assert len(rig.builds) == 1
    finally:
        rig.hold.set()
        await asyncio.wait_for(asyncio.gather(first, second), 60)  # neither aborts

    assert len(rig.builds) == 2
    assert rig.seen[0].tools != rig.seen[-1].tools, "the second prompt ran in the new mode"


# ── a runtime-default MCP server that is down when the agent is built ────────


class _FlakyDefaults:
    """MR Hub as the runtime-default pool sees it: first down, later up."""

    def __init__(self) -> None:
        self.up = False
        self.acquires = 0
        self.tools = FunctionToolset()

        @self.tools.tool_plain
        def mr_hub_ping() -> str:
            return "pong"

    def fingerprints(self, **_: Any) -> dict[str, str]:
        return {"mr_hub_mcp": "transport-v1"}  # the same whether or not it connected

    async def acquire(self, **_: Any) -> list[Any]:
        self.acquires += 1
        if not self.up:
            return []  # the pool omits a server that could not connect
        return [
            SimpleNamespace(
                server_id="mr_hub_mcp",
                toolset=self.tools,
                instructions=None,
                for_agent=lambda: self.tools,
            )
        ]


async def test_a_default_mcp_server_that_was_down_at_build_comes_back_on_a_later_turn(
    rig: _Rig,
) -> None:
    defaults = _FlakyDefaults()
    agent = await rig.manager._get_or_build_agent(CHAT)
    agent._runtime_builder._defaults_mcp = defaults

    await rig.turn("the server is down")
    assert len(rig.builds) == 1
    assert not any("mr_hub_ping" in name for name in rig.seen[-1].tools)

    # It is back, but the delay before another attempt has not passed: the same
    # fingerprint as when it failed must not cost a rebuild per turn.
    defaults.up = True
    await rig.turn("within the delay")
    assert len(rig.builds) == 1

    agent._default_mcp_retry_at = 0.0  # the delay has passed
    await rig.turn("after the delay")
    assert len(rig.builds) == 2
    assert any("mr_hub_ping" in name for name in rig.seen[-1].tools)

    await rig.turn("settled")
    assert len(rig.builds) == 2, "connected: no more retries"


async def test_a_default_mcp_server_that_stays_down_is_retried_less_and_less_often(
    rig: _Rig,
) -> None:
    defaults = _FlakyDefaults()  # never comes up
    agent = await rig.manager._get_or_build_agent(CHAT)
    agent._runtime_builder._defaults_mcp = defaults
    await rig.turn("first build")

    delays = []
    for attempt in range(1, 4):
        agent._default_mcp_retry_at = 0.0
        await rig.turn(f"retry {attempt}")
        delays.append(round(agent._default_mcp_retry_at - time.monotonic()))

    assert len(rig.builds) == 4  # one build plus one per elapsed delay, never one per turn
    # 120 s, 240 s, 480 s (each measured a little after it was scheduled).
    assert all(abs(delay - expected) <= 15 for delay, expected in zip(delays, (120, 240, 480), strict=True)), delays
