"""Cairnly's own tools for an external agent, however the agent reaches them.

The tools an external chat offers (inline pages, artifacts, the desktop
browser, Cairnly's skills, questions, the sub-agent, the transcript) are the same
pydantic-ai toolsets a native Cairnly run uses. A :class:`CairnlyToolkit` lists and
calls them outside a model run. How they reach the agent is the transport's
business: an ACP agent gets them as the ``cairnly`` MCP server
(:mod:`~local_runtime.acp.tool_bridge`), a native adapter hands them to its
agent in its own protocol (Codex's dynamic tools, say).

Every call is told to ``on_call`` as it starts and gets its result after, so
the turn's transcript records what Cairnly served, not the agent's report of it.
"""

from __future__ import annotations

import base64
import contextlib
import json
from collections.abc import AsyncGenerator, Callable, Sequence
from dataclasses import dataclass, field
from typing import Any

import structlog
from mcp import types
from pydantic_ai import ModelRetry, RunContext
from pydantic_ai.messages import BinaryContent, ToolReturn
from pydantic_ai.models.test import TestModel
from pydantic_ai.toolsets import AbstractToolset
from pydantic_ai.usage import RunUsage
from cairnly_sdk.core.errors import describe_exception

logger = structlog.get_logger(__name__)

# Tools that only read or display: an agent's permission prompt for them is
# answered without asking the user, as a native run never asks for them.
# Anything else (``run_skill_script`` runs code) goes to the approval sheet.
QUIET_TOOLS = frozenset(
    {
        "show_html",
        "preview_html",
        "list_skills",
        "load_skill",
        "read_skill_resource",
        "list_artifacts",
        "view_artifact",
        # The question is the ask: the sheet shows it, no permission first.
        "ask_user_question",
        # Delegating asks nothing; the sub-agent's own commands ask as they run.
        "subagent",
    }
)


@dataclass
class BridgeCall:
    """One call Cairnly served, as the chat's transcript records it.

    The agent's own report of the call is not trusted for this: agents name,
    wrap and summarise tool calls each their own way (T3 Code keeps its
    ``html_render`` pages server side for the same reason). The transcript
    takes the tool, arguments and result from here.
    """

    tool: str
    arguments: dict[str, Any]
    # The tool's text result once it returns; None while it runs.
    result: str | None = None
    is_error: bool = False


@dataclass(frozen=True)
class ToolSpec:
    """A tool as an agent is told about it."""

    name: str
    description: str
    input_schema: dict[str, Any]


@dataclass
class ToolOutcome:
    """A served call's result, as MCP content blocks (text and images)."""

    content: list[types.ContentBlock]
    is_error: bool = False

    @property
    def text(self) -> str:
        return "\n".join(
            block.text for block in self.content if isinstance(block, types.TextContent)
        )


def tool_context(deps: Any = None) -> RunContext[Any]:
    # Outside a model run there is no model or history; the toolsets use the
    # context only for per-run hiding (skills), retries, and file access.
    return RunContext(deps=deps, model=TestModel(), usage=RunUsage())


def content_blocks(value: Any) -> list[types.ContentBlock]:
    """A tool's return value as content blocks: images as images, the rest as text."""
    if isinstance(value, ToolReturn):
        blocks = content_blocks(value.return_value)
        extra = value.content
        if extra is not None:
            blocks.extend(content_blocks(list(extra) if isinstance(extra, list) else [extra]))
        return blocks
    if isinstance(value, list):
        return [block for item in value for block in content_blocks(item)]
    if isinstance(value, BinaryContent) and value.is_image:
        return [
            types.ImageContent(
                type="image",
                data=base64.b64encode(value.data).decode("ascii"),
                mime_type=value.media_type,
            )
        ]
    if isinstance(value, str):
        return [types.TextContent(type="text", text=value)]
    return [types.TextContent(type="text", text=json.dumps(value, ensure_ascii=False, default=str))]


@dataclass
class CairnlyToolkit:
    """The tools one chat's agent may call, and the toolsets that serve them."""

    chat_id: str
    toolsets: Sequence[AbstractToolset[Any]]
    # Desktop tools are a live session the chat holds; it is entered around
    # each call so a desktop restart under it is picked up.
    entered: Sequence[AbstractToolset[Any]] = ()
    # What the tools read as ``ctx.deps`` (``add_artifact_asset`` reads a
    # local source file through ``deps.backend.files``).
    deps: Any = None
    # Told of each call as it starts; the call object gets its result after.
    on_call: Callable[[BridgeCall], None] | None = None
    _tools: dict[str, tuple[AbstractToolset[Any], Any]] = field(default_factory=dict, repr=False)

    @contextlib.asynccontextmanager
    async def _entered(self) -> AsyncGenerator[None]:
        async with contextlib.AsyncExitStack() as stack:
            for toolset in self.entered:
                await stack.enter_async_context(toolset)
            yield

    async def _load(self) -> dict[str, tuple[AbstractToolset[Any], Any]]:
        tools: dict[str, tuple[AbstractToolset[Any], Any]] = {}
        context = tool_context(self.deps)
        for toolset in self.toolsets:
            try:
                found = await toolset.get_tools(context)
            except Exception as error:
                logger.warning("cairnly_toolkit_list_failed", error=describe_exception(error))
                continue
            for name, tool in found.items():
                tools.setdefault(name, (toolset, tool))
        self._tools = tools
        return tools

    async def specs(self) -> list[ToolSpec]:
        async with self._entered():
            tools = await self._load()
        return [
            ToolSpec(
                name=name,
                description=tool.tool_def.description or "",
                input_schema=tool.tool_def.parameters_json_schema,
            )
            for name, (_, tool) in tools.items()
        ]

    async def call(self, name: str, arguments: dict[str, Any] | None) -> ToolOutcome:
        """Serve one call, recording it for the transcript."""
        call = BridgeCall(tool=name, arguments=dict(arguments or {}))
        if self.on_call is not None:
            self.on_call(call)
        outcome = await self._serve(name, call.arguments)
        call.result = outcome.text
        call.is_error = outcome.is_error
        return outcome

    async def _serve(self, name: str, arguments: dict[str, Any]) -> ToolOutcome:
        async with self._entered():
            found = self._tools.get(name) or (await self._load()).get(name)
            if found is None:
                return ToolOutcome(
                    [types.TextContent(type="text", text=f"Unknown tool: {name}")], is_error=True
                )
            toolset, tool = found
            try:
                validated = tool.args_validator.validate_python(arguments)
                result = await toolset.call_tool(name, validated, tool_context(self.deps), tool)
            except ModelRetry as retry:
                return ToolOutcome([types.TextContent(type="text", text=retry.message)], True)
            except Exception as error:
                logger.info(
                    "cairnly_toolkit_call_failed",
                    chat_id=self.chat_id,
                    tool=name,
                    error=describe_exception(error),
                )
                return ToolOutcome(
                    [types.TextContent(type="text", text=describe_exception(error))], True
                )
        return ToolOutcome(content_blocks(result))
