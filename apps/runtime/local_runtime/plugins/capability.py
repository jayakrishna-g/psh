"""Run a plugin's capability without letting it break a chat or skip review."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Self

from pydantic_ai import RunContext
from pydantic_ai.capabilities import AbstractCapability, WrapperCapability
from pydantic_ai.toolsets import (
    AbstractToolset,
    AgentToolset,
    DynamicToolset,
    FunctionToolset,
    WrapperToolset,
)
from pydantic_ai.toolsets.abstract import ToolsetTool

from local_runtime.harness.auto_review import guard_external_toolset

if TYPE_CHECKING:
    from local_runtime.harness.auto_review.reviewer import AutoReviewer


@dataclass
class ToolNames:
    """Who owns each tool name in one agent; pydantic-ai rejects duplicates."""

    reserved: set[str] = field(default_factory=set)
    owners: dict[str, str] = field(default_factory=dict)

    def reserve(self, toolset: object) -> None:
        """Reserve a built-in toolset's names. MCP names are known only once listed."""
        if not isinstance(toolset, AbstractToolset):
            return

        def visit(leaf: AbstractToolset[Any]) -> None:
            if isinstance(leaf, FunctionToolset):
                self.reserved.update(leaf.tools)

        toolset.apply(visit)

    def claim(self, name: str, owner: str) -> bool:
        return name not in self.reserved and self.owners.setdefault(name, owner) == owner


@dataclass
class PluginToolset(WrapperToolset[Any]):
    """A plugin's tools. A failure to list them leaves them out of the chat."""

    plugin: str
    names: ToolNames
    report: Callable[[str, str], None]
    failed: bool = False

    @property
    def id(self) -> str | None:
        return self.wrapped.id

    def _fail(self, action: str, exc: Exception) -> None:
        self.failed = True
        self.report(self.plugin, f"could not {action}: {type(exc).__name__}: {exc}")

    async def for_run(self, ctx: RunContext[Any]) -> AbstractToolset[Any]:
        try:
            return await super().for_run(ctx)
        except Exception as exc:
            self._fail("start its tools", exc)
            return FunctionToolset()

    async def for_run_step(self, ctx: RunContext[Any]) -> AbstractToolset[Any]:
        try:
            return await super().for_run_step(ctx)
        except Exception as exc:
            self._fail("prepare its tools", exc)
            return self

    async def __aenter__(self) -> Self:
        self.failed = False
        try:
            await self.wrapped.__aenter__()
        except Exception as exc:
            self._fail("start its tools", exc)
        return self

    async def __aexit__(self, *args: Any) -> bool | None:
        try:
            return None if self.failed else await self.wrapped.__aexit__(*args)
        except Exception as exc:
            self._fail("stop its tools", exc)
            return None

    async def get_tools(self, ctx: RunContext[Any]) -> dict[str, ToolsetTool[Any]]:
        if self.failed:
            return {}
        try:
            tools = await self.wrapped.get_tools(ctx)
        except Exception as exc:
            self.report(self.plugin, f"could not list its tools: {type(exc).__name__}: {exc}")
            return {}
        kept = {name: tool for name, tool in tools.items() if self.names.claim(name, self.plugin)}
        if dropped := sorted(tools.keys() - kept.keys()):
            self.report(self.plugin, f"tools left out, their names are taken: {', '.join(dropped)}")
        return kept


@dataclass
class PluginCapability(WrapperCapability[Any]):
    """A capability from outside the runtime.

    Its tools have no approval layer of their own, so like MCP tools they go
    through ``guard_external_toolset``.
    """

    plugin: str = ""
    names: ToolNames = field(default_factory=ToolNames)
    reviewer: AutoReviewer | None = None
    report: Callable[[str, str], None] = lambda plugin, problem: None

    def get_toolset(self) -> AgentToolset[Any] | None:
        toolset = self.wrapped.get_toolset()
        if toolset is None:
            return None
        if not isinstance(toolset, AbstractToolset):
            toolset = DynamicToolset(toolset)
        return PluginToolset(guard_external_toolset(toolset, self.reviewer), self.plugin, self.names, self.report)

    async def compaction_context(self) -> str | None:
        """See ``capabilities/core/compaction_context.py``; optional for a plugin."""
        own = getattr(self.wrapped, "compaction_context", None)
        return await own() if own is not None else None

    async def for_run(self, ctx: RunContext[Any]) -> AbstractCapability[Any]:
        try:
            return await super().for_run(ctx)
        except Exception as exc:
            self.report(self.plugin, f"could not start: {type(exc).__name__}: {exc}")
            return _Nothing()


@dataclass
class _Nothing(AbstractCapability[Any]):
    """Stands in for a capability that could not start."""


def drop_unusable[T](
    build: Callable[[list[AbstractCapability[Any]]], T],
    capabilities: list[AbstractCapability[Any]],
) -> T:
    """Build an agent, leaving out the plugins whose capabilities make it fail.

    pydantic-ai rejects an agent whose capabilities clash (duplicate ids, an
    ordering that can't be met). Without plugins this is just ``build``.
    """
    try:
        return build(capabilities)
    except Exception:
        if not any(isinstance(c, PluginCapability) for c in capabilities):
            raise
    kept = [c for c in capabilities if not isinstance(c, PluginCapability)]
    built = build(kept)
    for plugin in (c for c in capabilities if isinstance(c, PluginCapability)):
        trial = [c for c in capabilities if c is plugin or any(c is k for k in kept)]
        try:
            built = build(trial)
        except Exception as exc:
            plugin.report(plugin.plugin, f"left out, the agent rejects it: {type(exc).__name__}: {exc}")
        else:
            kept = trial
    return built


def offers_tool(capabilities: list[AbstractCapability[Any]], name: str) -> bool:
    """Whether one of the capabilities has a function tool of this name."""
    names = ToolNames()
    for capability in capabilities:
        names.reserve(capability.get_toolset())
    return name in names.reserved


def reserve_tool_names(capabilities: list[AbstractCapability[Any]], toolset: object) -> None:
    """Keep plugins off the tool names of a toolset added beside ``capabilities``."""
    for capability in capabilities:
        if isinstance(capability, PluginCapability):
            capability.names.reserve(toolset)
