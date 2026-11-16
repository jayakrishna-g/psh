"""Config servers' tools reach the agent as ``mcp__<server>__<tool>``.

Without the server namespace, two servers with a same-named tool failed every
turn in the workspace: pydantic-ai refuses duplicate tool names.
"""

from __future__ import annotations

import re

import pytest
from local_runtime.mcp.tool_names import (
    MAX_SERVER_NAMESPACE_LENGTH,
    MAX_TOOL_NAME_LENGTH,
    ServerToolNames,
    ServerToolNameViews,
    agent_tool_name,
    server_namespace,
)
from pydantic_ai import Agent, RunContext
from pydantic_ai.messages import ToolReturnPart
from pydantic_ai.models.test import TestModel
from pydantic_ai.toolsets import FunctionToolset

# What every model API accepts in a tool name (OpenAI's rule is the strictest).
VALID_TOOL_NAME = re.compile(rf"^[A-Za-z0-9_-]{{1,{MAX_TOOL_NAME_LENGTH}}}$")


def test_plain_alias_and_tool_keep_their_names() -> None:
    assert agent_tool_name("github", "create_issue") == "mcp__github__create_issue"
    assert agent_tool_name("my-Server_2", "List-Things") == "mcp__my-Server_2__List-Things"


@pytest.mark.parametrize("alias", ["context7.com", "my server", "a/b", "team__tools", "_x_"])
def test_other_aliases_are_cleaned_and_hashed(alias: str) -> None:
    namespace = server_namespace(alias)

    assert re.fullmatch(r"[A-Za-z0-9_-]+-[0-9a-f]{6}", namespace)
    # `__` separates server and tool, so it never appears inside the server part.
    assert "__" not in namespace


def test_aliases_that_clean_up_alike_stay_distinct() -> None:
    names = {server_namespace(alias) for alias in ("a.b", "a/b", "a b", "a_b")}

    assert len(names) == 4


def test_long_alias_is_capped() -> None:
    alias = "modelcontextprotocol-servers-everything-reference"

    namespace = server_namespace(alias)

    assert len(namespace) <= MAX_SERVER_NAMESPACE_LENGTH
    assert namespace.startswith("modelcontextprotocol-")
    assert namespace != server_namespace(alias + "-2")


@pytest.mark.parametrize(
    ("alias", "tool"),
    [
        ("modelcontextprotocol-servers-everything-reference", "list_pull_request_review_comments"),
        ("a" * 200, "b" * 200),
        ("github", "files/read.v2"),
        ("x", ""),
    ],
)
def test_every_name_is_one_model_apis_accept(alias: str, tool: str) -> None:
    assert VALID_TOOL_NAME.fullmatch(agent_tool_name(alias, tool))


def test_tool_names_shortened_alike_stay_distinct() -> None:
    alias = "modelcontextprotocol-servers-everything-reference"
    first = agent_tool_name(alias, "list_pull_request_review_comments_for_repository")
    second = agent_tool_name(alias, "list_pull_request_review_comments_for_organization")

    assert first != second
    assert len(first) == len(second) == MAX_TOOL_NAME_LENGTH


def test_cleaned_tool_names_stay_distinct() -> None:
    assert agent_tool_name("s", "files.read") != agent_tool_name("s", "files_read")


def _server(label: str) -> FunctionToolset:
    toolset = FunctionToolset()

    @toolset.tool
    def search(ctx: RunContext, query: str) -> str:
        return f"{label}:{ctx.tool_name}:{query}"

    return toolset


def test_two_servers_with_the_same_tool_name_share_one_agent() -> None:
    agent = Agent(
        TestModel(),
        toolsets=[
            ServerToolNames(_server("alpha"), "alpha"),
            ServerToolNames(_server("beta"), "beta"),
        ],
    )

    result = agent.run_sync("find it")

    returns = {
        part.tool_name: part.content
        for message in result.all_messages()
        for part in message.parts
        if isinstance(part, ToolReturnPart)
    }
    # Each call reaches its own server, under the server's own tool name.
    assert returns == {
        "mcp__alpha__search": "alpha:search:a",
        "mcp__beta__search": "beta:search:a",
    }


@pytest.mark.asyncio
async def test_a_hashed_tool_name_routes_to_the_servers_own_name() -> None:
    toolset = FunctionToolset()

    @toolset.tool_plain(name="files.read")
    def read(path: str) -> str:
        return f"read {path}"

    agent = Agent(TestModel(), toolsets=[ServerToolNames(toolset, "fs")])

    result = await agent.run("read it")

    (name,) = {
        part.tool_name
        for message in result.all_messages()
        for part in message.parts
        if isinstance(part, ToolReturnPart)
    }
    assert name == agent_tool_name("fs", "files.read")
    assert VALID_TOOL_NAME.fullmatch(name)
    assert "read a" in result.output


class _Pool:
    """The slice of McpConnections the views read."""

    def __init__(self, connected: dict[str, object], known: set[str] | None = None) -> None:
        self.connected = dict(connected)
        self.known = set(known if known is not None else connected)

    def known_aliases(self) -> set[str]:
        return set(self.known) | set(self.connected)

    def connected_aliases(self) -> set[str]:
        return set(self.connected)

    def get(self, alias: str) -> object | None:
        return self.connected.get(alias)


def test_views_keep_their_identity_while_the_pool_holds_the_same_server() -> None:
    """Chat agents rebuild when their MCP toolsets are not the identical objects
    the workspace hands out now (ChatAgent._toolsets_changed). A fresh wrapper
    per call rebuilt every chat's agent on every turn."""
    alpha, beta = FunctionToolset(), FunctionToolset()
    pool = _Pool({"alpha": alpha, "beta": beta})
    views = ServerToolNameViews()

    first = views.for_pool(pool)
    assert [view.alias for view in first] == ["alpha", "beta"]
    assert [view.wrapped for view in first] == [alpha, beta]
    assert all(a is b for a, b in zip(first, views.for_pool(pool), strict=True))

    # A dropped server is left out while dead and comes back as the same view
    # once the pool revives the same object.
    del pool.connected["alpha"]
    assert [view.alias for view in views.for_pool(pool)] == ["beta"]
    pool.connected["alpha"] = alpha
    assert views.for_pool(pool)[0] is first[0]

    # A reconfigured server is a new object, so its view changes.
    pool.connected["alpha"] = FunctionToolset()
    assert views.for_pool(pool)[0] is not first[0]

    # Excluded aliases (a chat's disabled servers) do not disturb other views.
    assert views.for_pool(pool, exclude={"alpha"}) == [first[1]]
    assert views.for_pool(pool, exclude={"alpha"})[0] is first[1]


def test_views_of_removed_servers_are_dropped() -> None:
    server = FunctionToolset()
    pool = _Pool({"gone": server})
    views = ServerToolNameViews()
    first = views.for_pool(pool)

    pool.connected.clear()
    pool.known.clear()
    assert views.for_pool(pool) == []

    pool.connected["gone"] = server
    assert views.for_pool(pool)[0] is not first[0]
