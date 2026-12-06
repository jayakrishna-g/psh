"""Plugins load from config.toml and installed packages, and cannot break a chat."""

from __future__ import annotations

import importlib
import json
import sys
import textwrap
from collections.abc import Callable
from contextlib import AsyncExitStack
from importlib.metadata import distributions
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from local_runtime.harness.auto_review.policy import Tier, TrustBoundary, classify_action
from local_runtime.harness.auto_review.toolset import AutoReviewToolset
from local_runtime.harness.capabilities.core.compaction_context import collect_compaction_context
from local_runtime.harness.capabilities.personalization import PersonalizationCapability
from local_runtime.harness.capabilities.subagent.provider import RuntimeSubAgentCapability
from local_runtime.harness.capabilities.todo.capability import RuntimeTodoCapability
from local_runtime.harness.deps import HarnessDeps
from local_runtime.harness.factory import build_backend, build_capabilities
from local_runtime.main import create_runtime_app
from local_runtime.persistence.chat.message_store import MessageStore
from local_runtime.plugins.api import CHATS, AgentInfo, CairnlyPlugin
from local_runtime.plugins.capability import PluginCapability, ToolNames, drop_unusable
from local_runtime.plugins.manager import ENTRY_POINT_GROUP, PluginManager
from local_runtime.plugins.ordering import load_order
from local_runtime.settings import RuntimeSettings
from pydantic_ai import Agent
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.messages import ModelResponse, TextPart
from pydantic_ai.models.function import AgentInfo as ModelInfo
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.models.test import TestModel
from pydantic_ai.toolsets import FunctionToolset

CAPABILITY = """
from dataclasses import dataclass
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.toolsets import FunctionToolset

@dataclass
class Greeter(AbstractCapability):
    tool: str = "greet"

    def get_toolset(self):
        async def call() -> str:
            return "hello"
        toolset = FunctionToolset()
        toolset.add_function(call, name=self.tool)
        return toolset
"""


@pytest.fixture
def site(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A folder of installed packages the runtime can import from."""
    root = tmp_path / "site"
    root.mkdir()
    monkeypatch.syspath_prepend(str(root))
    modules: list[str] = []

    def install(module: str, source: str, *, entry_points: dict[str, str] | None = None) -> None:
        (root / f"{module}.py").write_text(textwrap.dedent(source))
        modules.append(module)
        info = root / f"{module}-1.0.dist-info"
        info.mkdir()
        (info / "METADATA").write_text(f"Metadata-Version: 2.1\nName: {module}\nVersion: 1.0\n")
        lines = [f"{name} = {target}" for name, target in (entry_points or {}).items()]
        (info / "entry_points.txt").write_text("\n".join([f"[{ENTRY_POINT_GROUP}]", *lines]))
        importlib.invalidate_caches()

    yield install
    for module in modules:
        sys.modules.pop(module, None)


@pytest.fixture
def data_dir(tmp_path: Path) -> Path:
    path = tmp_path / "data"
    path.mkdir(exist_ok=True)
    return path


@pytest.fixture
def manager(data_dir: Path, tmp_path: Path) -> PluginManager:
    # Real discovery, limited to the test's packages.
    def discover():
        return [
            point
            for dist in distributions(path=[str(tmp_path / "site")])
            for point in dist.entry_points
            if point.group == ENTRY_POINT_GROUP
        ]

    return PluginManager(data_dir, discover=discover, builtins=lambda: [])


def configure(data_dir: Path, text: str) -> None:
    (data_dir / "config.toml").write_text(textwrap.dedent(text))


def capabilities(manager: PluginManager) -> list[AbstractCapability[Any]]:
    return manager.snapshot().capabilities(AgentInfo(chat_id="c"), reviewer=None, names=ToolNames())


async def tools_offered(caps: list[AbstractCapability[Any]], deps: Any = None) -> set[str]:
    """The tools the model is actually offered in a run."""
    seen: set[str] = set()

    def model(messages: list[Any], info: ModelInfo) -> ModelResponse:
        seen.update(tool.name for tool in info.function_tools)
        return ModelResponse(parts=[TextPart("done")])

    agent = drop_unusable(lambda usable: Agent(FunctionModel(model), capabilities=usable), caps)
    await agent.run("hi", deps=deps)
    return seen


# ── config.toml ─────────────────────────────────────────────────────────────


async def test_no_config_adds_nothing(manager: PluginManager):
    assert capabilities(manager) == []
    assert manager.status()["problems"] == {}


async def test_capability_loads_by_import_path_with_options(manager, data_dir, site):
    site("greeter", CAPABILITY)
    configure(
        data_dir,
        """
        [plugins]
        capabilities = ["greeter:Greeter", { spec = "greeter:Greeter", options = { tool = "wave" } }]
        """,
    )
    assert await tools_offered(capabilities(manager)) == {"greet", "wave"}
    assert manager.status()["problems"] == {}


async def test_published_package_works_as_is(manager, data_dir):
    configure(data_dir, '[plugins]\ncapabilities = ["pydantic_ai_todo:TodoCapability"]')
    assert "write_todos" in await tools_offered(capabilities(manager))


async def test_capability_loads_by_serialization_name(manager, data_dir):
    configure(data_dir, '[plugins]\ncapabilities = [{ spec = "Thinking", options = { effort = "low" } }]')
    [capability] = capabilities(manager)
    assert capability.get_model_settings() == {"thinking": "low"}


async def test_edits_apply_without_restart_and_a_bad_edit_keeps_the_last(manager, data_dir, site):
    site("greeter", CAPABILITY)
    before = manager.snapshot()
    configure(data_dir, '[plugins]\ncapabilities = ["greeter:Greeter"]')
    good = manager.snapshot()
    assert good != before
    assert manager.snapshot() == good

    configure(data_dir, "[plugins\n")
    assert manager.snapshot() == good
    assert "config.toml" in manager.status()["problems"]

    (data_dir / "config.toml").unlink()
    assert manager.snapshot() == before
    assert manager.status()["problems"] == {}


@pytest.mark.parametrize(
    "spec", ["no_such_module:Thing", "greeter:Missing", "NoSuchName", "json:JSONDecoder", "exits:Thing"]
)
async def test_one_bad_capability_does_not_affect_the_others(manager, data_dir, site, spec):
    site("greeter", CAPABILITY)
    site("exits", "raise SystemExit(1)")
    configure(data_dir, f'[plugins]\ncapabilities = ["{spec}", "greeter:Greeter"]')
    assert await tools_offered(capabilities(manager)) == {"greet"}
    assert list(manager.status()["problems"]) == [spec]


async def test_rejected_settings_are_not_echoed(manager, data_dir, site):
    site(
        "keyed",
        """
        from pydantic import BaseModel
        class S(BaseModel):
            api_key: int
        class P:
            def settings_model(self): return S
        """,
        entry_points={"keyed": "keyed:P"},
    )
    configure(data_dir, '[plugins.settings.keyed]\napi_key = "sk-secret"')
    async with AsyncExitStack() as resources:
        await manager.start(resources)
        problem = manager.status()["problems"]["keyed"]
        assert "api_key" in problem
        assert "sk-secret" not in json.dumps(manager.status())


# ── Isolation ───────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "body",
    [
        "def get_toolset(self): raise RuntimeError('x')",
        "async def for_run(self, ctx): raise RuntimeError('x')",
        "def get_toolset(self): return Broken()",
        "def get_toolset(self): return NoEntry()",
        "def get_toolset(self): return factory",
        "def for_agent(self, agent): raise RuntimeError('x')",
    ],
)
async def test_a_failing_capability_is_left_out_of_the_run(manager, data_dir, site, body):
    site("greeter", CAPABILITY)
    site(
        "broken",
        f"""
from dataclasses import dataclass
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.toolsets import FunctionToolset
class Broken(FunctionToolset):
    async def get_tools(self, ctx): raise RuntimeError('x')
class NoEntry(FunctionToolset):
    async def __aenter__(self): raise RuntimeError('x')
def factory(ctx): raise RuntimeError('x')
@dataclass
class Bad(AbstractCapability):
    {body}
""",
    )
    configure(data_dir, '[plugins]\ncapabilities = ["broken:Bad", "greeter:Greeter"]')
    assert await tools_offered(capabilities(manager)) == {"greet"}
    assert "broken:Bad" in manager.status()["problems"]


async def test_capabilities_the_agent_rejects_are_left_out(manager, data_dir, site):
    site(
        "twins",
        CAPABILITY
        + """
@dataclass
class A(Greeter):
    tool: str = "a"
    def __post_init__(self): self.id = "same"
@dataclass
class B(A):
    tool: str = "b"
""",
    )
    configure(data_dir, '[plugins]\ncapabilities = ["twins:A", "twins:B"]')
    assert await tools_offered(capabilities(manager)) == {"a"}
    assert "twins:B" in manager.status()["problems"]


def test_an_agent_that_fails_without_plugins_still_fails():
    def build(_: object) -> None:
        raise ValueError("unrelated")

    with pytest.raises(ValueError, match="unrelated"):
        drop_unusable(build, [])


async def test_two_plugins_with_one_tool_name_keep_the_first(manager, data_dir, site):
    site("greeter", CAPABILITY)
    site("other", CAPABILITY)
    configure(data_dir, '[plugins]\ncapabilities = ["greeter:Greeter", "other:Greeter"]')
    assert await tools_offered(capabilities(manager)) == {"greet"}
    assert "greet" in manager.status()["problems"]["other:Greeter"]


# ── The chat agent ──────────────────────────────────────────────────────────


def stack(manager: PluginManager, workspace: Path, **kwargs: Any) -> list[AbstractCapability[Any]]:
    built, _ = build_capabilities("edit", workspace_root=workspace, plugins=manager.snapshot(), **kwargs)
    return built


async def test_builtin_tools_win_over_a_plugins(manager, data_dir, tmp_path, site):
    site("greeter", CAPABILITY)
    configure(
        data_dir,
        '[plugins]\ncapabilities = [{ spec = "greeter:Greeter", options = { tool = "read" } }, "greeter:Greeter"]',
    )
    caps = stack(manager, tmp_path)
    mine = [c for c in caps if isinstance(c, PluginCapability)]
    assert len(mine) == 2
    assert await tools_offered(list(mine)) == {"greet"}


async def test_plugin_tools_are_reviewed_in_auto_mode(manager, data_dir, tmp_path, site):
    site("greeter", CAPABILITY)
    configure(data_dir, '[plugins]\ncapabilities = ["greeter:Greeter"]')

    def reviewed(caps: list[AbstractCapability[Any]]) -> bool:
        [plugin] = [c for c in caps if isinstance(c, PluginCapability)]
        toolset = plugin.get_toolset()
        return isinstance(toolset.wrapped, AutoReviewToolset) and toolset.wrapped.review_all

    assert reviewed(stack(manager, tmp_path, auto_mode=True, subagent_model="test"))
    assert not reviewed(stack(manager, tmp_path))


# ── Installed packages ──────────────────────────────────────────────────────


def plugin_source(name: str, body: str = "", provides: tuple = (), requires: tuple = ()) -> str:
    return f"""
from contextlib import AsyncExitStack
import events
class Plugin:
    name = {name!r}
    provides = {provides!r}
    requires = {requires!r}
    async def start(self, ctx):
        events.log.append("start {name}")
        for service in self.provides:
            ctx.provide(service, service.upper())
        for service in self.requires:
            events.log.append(ctx.service(service))
        stack = AsyncExitStack()
        stack.callback(events.log.append, "stop {name}")
        return stack
{textwrap.indent(textwrap.dedent(body), "    ")}
"""


@pytest.fixture
def events(site: Callable[..., None]) -> SimpleNamespace:
    site("events", "log = []")
    return importlib.import_module("events")


async def test_plugins_start_after_what_they_require_and_stop_in_reverse(manager, site, events):
    site("aaa", plugin_source("aaa", requires=("db",)), entry_points={"aaa": "aaa:Plugin"})
    site("zzz", plugin_source("zzz", provides=("db",)), entry_points={"zzz": "zzz:Plugin"})
    async with AsyncExitStack() as resources:
        await manager.start(resources)
        assert events.log == ["start zzz", "start aaa", "DB"]
        assert manager.status()["problems"] == {}
    assert events.log[3:] == ["stop aaa", "stop zzz"]
    assert manager.running == []


async def test_a_plugin_whose_provider_failed_is_not_started(manager, site, events):
    site("aaa", plugin_source("aaa", requires=("db",)), entry_points={"aaa": "aaa:Plugin"})
    site("zzz", "class Plugin:\n    provides = ('db',)\n", entry_points={"zzz": "zzz:Plugin"})
    async with AsyncExitStack() as resources:
        await manager.start(resources)
        assert events.log == []
        assert set(manager.status()["problems"]) == {"aaa", "zzz"}


async def test_a_plugin_that_fails_after_starting_is_undone(manager, site, events):
    body = "def routes(self, ctx): raise RuntimeError('x')"
    site("aaa", plugin_source("aaa", body), entry_points={"aaa": "aaa:Plugin"})
    async with AsyncExitStack() as resources:
        await manager.start(resources)
        assert events.log == ["start aaa", "stop aaa"]
        assert manager.running == []


async def test_a_disabled_plugin_is_never_imported(manager, data_dir, site):
    site("off", "raise AssertionError('imported')", entry_points={"off": "off:Plugin"})
    configure(data_dir, '[plugins]\ndisabled = ["off"]')
    async with AsyncExitStack() as resources:
        await manager.start(resources)
        status = manager.status()
    assert status["disabled"] == ["off"]
    assert status["problems"] == {}
    assert "off" not in sys.modules


async def test_an_unreadable_config_starts_no_plugin(manager, data_dir, site):
    """It may be the file that disables one."""
    site("off", "raise AssertionError('imported')", entry_points={"off": "off:Plugin"})
    configure(data_dir, "[plugins\n")
    async with AsyncExitStack() as resources:
        await manager.start(resources)
        assert list(manager.status()["problems"]) == ["config.toml"]
    assert "off" not in sys.modules


async def test_services_must_be_declared(manager, site, events):
    body = "def capabilities(self, ctx): return ctx.service('db')"
    site("aaa", plugin_source("aaa", body), entry_points={"aaa": "aaa:Plugin"})
    async with AsyncExitStack() as resources:
        await manager.start(resources)
        assert capabilities(manager) == []
        assert "without listing it in requires" in manager.status()["problems"]["aaa"]


async def test_a_plugin_adds_settings_capabilities_and_a_spec_name(manager, data_dir, site):
    site(
        "full",
        CAPABILITY
        + """
from pydantic import BaseModel
from local_runtime.plugins import CairnlyPlugin
class Settings(BaseModel):
    tool: str = "greet"
class Full(CairnlyPlugin):
    name = "full"
    def settings_model(self): return Settings
    def capability_types(self): return [Greeter]
    def capabilities(self, ctx): return [Greeter(tool=ctx.settings.tool + "_" + ctx.agent.chat_id)]
""",
        entry_points={"full": "full:Full"},
    )
    configure(data_dir, '[plugins]\ncapabilities = ["Greeter"]\n[plugins.settings.full]\ntool = "hi"')
    async with AsyncExitStack() as resources:
        await manager.start(resources)
        assert await tools_offered(capabilities(manager)) == {"hi_c", "greet"}


# ── Built-in plugins ────────────────────────────────────────────────────────


def with_builtins(data_dir: Path, discover: Any = lambda: []) -> PluginManager:
    return PluginManager(data_dir, discover=discover)


async def test_todo_can_be_replaced_by_a_published_package(data_dir, tmp_path):
    configure(data_dir, '[plugins]\ndisabled = ["todo"]\ncapabilities = ["pydantic_ai_todo:TodoCapability"]')
    manager = with_builtins(data_dir)
    async with AsyncExitStack() as resources:
        await manager.start(resources, services={CHATS: None})
        mine = [c for c in stack(manager, tmp_path) if isinstance(c, PluginCapability)]
        assert "write_todos" in await tools_offered(list(mine))
        assert manager.status()["problems"] == {}


async def test_the_builtin_wins_while_it_is_on(data_dir, tmp_path):
    configure(data_dir, '[plugins]\ncapabilities = ["pydantic_ai_todo:TodoCapability"]')
    manager = with_builtins(data_dir)
    async with AsyncExitStack() as resources:
        await manager.start(resources, services={CHATS: None})
        caps = stack(manager, tmp_path)
        assert any(isinstance(c, RuntimeTodoCapability) for c in caps)
        mine = [c for c in caps if isinstance(c, PluginCapability)]
        assert await tools_offered(list(mine)) == set()
        assert "write_todos" in manager.status()["problems"]["pydantic_ai_todo:TodoCapability"]


BUILTIN_TOOLS = {
    "time": {"current_time"},
    "todo": {"read_todos", "write_todos"},
    "web": {"web_fetch"},
    "memory": {"list_memory", "read_memory_entry"},
    "plan": {"read_active_plan", "list_plans"},
    "inline_html": {"show_html", "preview_html"},
    "transcript": {"search_transcript", "read_transcript"},
}


def chat_stack(manager: PluginManager, tmp_path: Path, **kwargs: Any) -> list[AbstractCapability[Any]]:
    """A chat's stack, with its transcript and the desktop attached."""
    return stack(
        manager,
        tmp_path,
        workspace_id="w",
        chat_id="c",
        message_store=MessageStore(data_root=tmp_path, sessionmaker=None),
        desktop_mcp=[("desktop", FunctionToolset(id="desktop"), None)],
        **kwargs,
    )


async def tools_streamed(caps: list[AbstractCapability[Any]], deps: Any) -> set[str]:
    """The tools a whole runtime stack offers; its capabilities stream the run."""
    seen: set[str] = set()

    async def model(messages: list[Any], info: ModelInfo) -> Any:
        seen.update(tool.name for tool in info.function_tools)
        yield "done"

    await Agent(FunctionModel(stream_function=model), capabilities=caps, deps_type=HarnessDeps).run("hi", deps=deps)
    return seen


@pytest.mark.parametrize("name", sorted(BUILTIN_TOOLS))
async def test_each_builtin_can_be_turned_off(data_dir, tmp_path, name):
    deps = HarnessDeps(backend=build_backend(tmp_path))
    every = set().union(*BUILTIN_TOOLS.values())
    async with AsyncExitStack() as resources:
        manager = with_builtins(data_dir)
        await manager.start(resources, services={CHATS: None})
        assert every <= await tools_streamed(chat_stack(manager, tmp_path), deps)
    configure(data_dir, f'[plugins]\ndisabled = ["{name}"]')
    async with AsyncExitStack() as resources:
        manager = with_builtins(data_dir)
        await manager.start(resources, services={CHATS: None})
        offered = await tools_streamed(chat_stack(manager, tmp_path), deps)
        assert not BUILTIN_TOOLS[name] & offered
        assert every - BUILTIN_TOOLS[name] <= offered


async def test_subagents_keep_the_clock_only_while_time_is_on(data_dir, tmp_path):
    def subagent_clock(manager: PluginManager) -> bool:
        caps = stack(manager, tmp_path, subagent_model=TestModel())
        [subagents] = [c for c in caps if isinstance(c, RuntimeSubAgentCapability)]
        assert subagents.toolsets_factory is not None
        return any(getattr(t, "id", None) == "time" for t in subagents.toolsets_factory(None))

    async with AsyncExitStack() as resources:
        manager = with_builtins(data_dir)
        await manager.start(resources, services={CHATS: None})
        assert subagent_clock(manager)
    configure(data_dir, '[plugins]\ndisabled = ["time"]')
    async with AsyncExitStack() as resources:
        manager = with_builtins(data_dir)
        await manager.start(resources, services={CHATS: None})
        assert not subagent_clock(manager)


async def test_personalization_is_off_for_subagents_too(data_dir, tmp_path):
    def applied(manager: PluginManager) -> list[bool]:
        caps = stack(manager, tmp_path, subagent_model=TestModel())
        [subagents] = [c for c in caps if isinstance(c, RuntimeSubAgentCapability)]
        [general] = [c for c in subagents.subagents or [] if c["name"] == "general-purpose"]
        child = general.get("agent_kwargs", {}).get("capabilities", [])
        return [
            any(isinstance(c, PersonalizationCapability) for c in caps),
            any(isinstance(c, PersonalizationCapability) for c in child),
        ]

    async with AsyncExitStack() as resources:
        manager = with_builtins(data_dir)
        await manager.start(resources, services={CHATS: None})
        assert applied(manager) == [True, True]
    configure(data_dir, '[plugins]\ndisabled = ["personalization"]')
    async with AsyncExitStack() as resources:
        manager = with_builtins(data_dir)
        await manager.start(resources, services={CHATS: None})
        assert applied(manager) == [False, False]


async def test_the_builtins_join_the_agent_in_their_listed_order(data_dir, tmp_path):
    async with AsyncExitStack() as resources:
        manager = with_builtins(data_dir)
        await manager.start(resources, services={CHATS: None})
        names = [type(c).__name__ for c in chat_stack(manager, tmp_path)]
    order = [
        "TimeCapability",
        "RuntimeTodoCapability",
        "RuntimeWebFetchCapability",
        "MemoryCapability",
        "PlanCapability",
        "ArtifactsCapability",
        "InlineHtmlCapability",
        "TranscriptCapability",
        "PersonalizationCapability",
    ]
    assert [n for n in names if n in order] == [n for n in order if n in names]
    assert set(order) - set(names) <= {"ArtifactsCapability"}


async def test_an_unreadable_config_still_starts_the_builtins(data_dir):
    configure(data_dir, "[plugins\n")
    manager = with_builtins(data_dir)
    async with AsyncExitStack() as resources:
        await manager.start(resources, services={CHATS: None})
        running = {p["name"] for p in manager.status()["plugins"] if p["running"]}
        assert running == {"time", "todo", "web", "memory", "plan", "inline_html", "transcript", "personalization"}


async def test_a_package_cannot_take_a_builtins_name(manager, data_dir, site):
    site("fake", "raise AssertionError('imported')", entry_points={"todo": "fake:Plugin"})
    both = with_builtins(data_dir, manager._discover)
    async with AsyncExitStack() as resources:
        await both.start(resources, services={CHATS: None})
        [todo] = [p for p in both.status()["plugins"] if p["name"] == "todo"]
        assert todo["builtin"] and todo["running"]
        assert "already has this name" in both.status()["problems"]["todo"]
    assert "fake" not in sys.modules


async def test_a_builtin_that_fails_is_left_out(data_dir, tmp_path):
    class Broken(CairnlyPlugin):
        name = "broken"

        def capabilities(self, ctx):
            raise RuntimeError("no")

    manager = PluginManager(data_dir, discover=lambda: [], builtins=lambda: [Broken()])
    async with AsyncExitStack() as resources:
        await manager.start(resources)
        assert stack(manager, tmp_path)
        assert "no" in manager.status()["problems"]["broken"]


async def test_the_runtimes_services_can_be_required_but_not_replaced(manager, site, events):
    site("aaa", plugin_source("aaa", requires=("chats",)), entry_points={"aaa": "aaa:Plugin"})
    site("bbb", plugin_source("bbb", provides=("chats",)), entry_points={"bbb": "bbb:Plugin"})
    async with AsyncExitStack() as resources:
        await manager.start(resources, services={CHATS: "the chat service"})
        assert events.log == ["start aaa", "the chat service"]
        assert list(manager.status()["problems"]) == ["bbb"]


async def test_a_plugins_state_survives_compaction(manager, data_dir, site):
    body = "\n    async def compaction_context(self): return 'still true'\n"
    site("greeter", CAPABILITY + body)
    site("plain", CAPABILITY)
    configure(data_dir, '[plugins]\ncapabilities = ["greeter:Greeter", "plain:Greeter"]')
    assert await collect_compaction_context(capabilities(manager)) == "still true"


def test_a_tool_named_like_a_builtins_is_reviewed_from_outside(tmp_path):
    boundary = TrustBoundary(workspace_root=tmp_path)
    for name in ("write_todos", "read_todos", "read_active_plan", "list_plans"):
        assert classify_action(name, {}, boundary)[0] is Tier.ALLOWLIST
        assert classify_action(name, {}, boundary, console=False)[0] is Tier.REVIEWABLE


def plugin(name: str, provides: tuple[str, ...] = (), requires: tuple[str, ...] = ()) -> Any:
    return SimpleNamespace(name=name, provides=provides, requires=requires)


def test_load_order_reports_what_cannot_load():
    ordered, problems = load_order(
        [
            plugin("base", provides=("a",)),
            plugin("user", requires=("a",)),
            plugin("second", provides=("a",)),
            plugin("lost", requires=("nowhere",)),
            plugin("left", provides=("l",), requires=("r",)),
            plugin("right", provides=("r",), requires=("l",)),
            plugin("after", requires=("l",)),
        ]
    )
    assert [p.name for p in ordered] == ["base", "user"]
    assert set(problems) == {"second", "lost", "left", "right", "after"}
    assert "nowhere" in problems["lost"]
    assert "base" in problems["second"]


# ── HTTP ────────────────────────────────────────────────────────────────────


def test_routes_are_served_behind_the_token_and_removed_at_shutdown(runtime_settings: RuntimeSettings, site, events):
    body = """
    def routes(self, ctx):
        from fastapi import APIRouter
        router = APIRouter()
        @router.get("/ping")
        async def ping(): return {"pong": ctx.name}
        return router
    """
    site("webby", plugin_source("webby", body), entry_points={"webby": "webby:Plugin"})
    app = create_runtime_app(runtime_settings, auth_token="t")
    auth = {"Authorization": "Bearer t"}
    with TestClient(app) as client:
        assert client.get("/api/plugins/webby/ping").status_code == 401
        assert client.get("/api/plugins/webby/ping", headers=auth).json() == {"pong": "webby"}
        assert client.get("/api/plugins").status_code == 401
        status = client.get("/api/plugins", headers=auth).json()
        assert {"name": "webby", "distribution": "webby", "running": True}.items() <= {p["name"]: p for p in status["plugins"]}["webby"].items()
    assert events.log == ["start webby", "stop webby"]
    paths = [getattr(route, "path", "") for route in app.other_asgi_app.routes]
    assert "/api/plugins/webby/ping" not in paths
    assert "/api/plugins" in paths


def test_memory_and_plan_routes_go_with_their_plugins(runtime_settings: RuntimeSettings):
    plans = "/api/workspaces/{workspace_id}/chats/{chat_id}/plans"

    def served(app: Any) -> set[str]:
        return {getattr(route, "path", "") for route in app.other_asgi_app.routes}

    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        assert client.get("/api/memory").status_code == 200
        assert plans in served(app)
    data_dir = runtime_settings.resolved_data_dir
    data_dir.mkdir(parents=True, exist_ok=True)
    configure(data_dir, '[plugins]\ndisabled = ["memory", "plan"]')
    app = create_runtime_app(runtime_settings)
    with TestClient(app) as client:
        assert client.get("/api/memory").status_code == 404
        assert plans not in served(app)


def test_a_broken_plugin_does_not_stop_the_runtime(runtime_settings: RuntimeSettings, site):
    site("bad", "raise SystemExit(3)", entry_points={"bad": "bad:Plugin"})
    with TestClient(create_runtime_app(runtime_settings)) as client:
        assert client.get("/health").status_code == 200
        assert "bad" in client.get("/api/plugins").json()["problems"]
