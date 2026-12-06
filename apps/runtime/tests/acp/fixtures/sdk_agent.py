"""An independent ACP SDK agent used through a real subprocess in client tests."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import os
import re
import subprocess
import sys
from typing import Any
from uuid import uuid4

from acp import Agent, RequestError, run_agent
from acp.schema import (
    AgentCapabilities,
    AgentMessageChunk,
    AgentPlanUpdate,
    AuthenticateResponse,
    AvailableCommandsUpdate,
    ConfigOptionUpdate,
    ElicitationFormSessionMode,
    Implementation,
    InitializeResponse,
    LoadSessionResponse,
    NewSessionResponse,
    PermissionOption,
    PromptResponse,
    SetSessionConfigOptionResponse,
    TextContentBlock,
    ToolCallProgress,
    ToolCallStart,
    ToolCallUpdate,
    UsageUpdate,
)

# ACP_TEST_AUTH=1: the agent needs signing in and offers each kind of method.
REQUIRES_SIGN_IN = bool(os.environ.get("ACP_TEST_AUTH"))
AUTH_METHODS = [
    {"id": "browser-login", "name": "Sign in with a browser"},
    {
        "type": "terminal",
        "id": "cli-login",
        "name": "Log in in a terminal",
        "args": ["--login", "my account"],
        "env": {"LOGIN_MODE": "device"},
    },
    {
        "type": "env_var",
        "id": "api-key",
        "name": "API key",
        "vars": [{"name": "TEST_API_KEY", "label": "Key"}],
        "link": "https://example.test/keys",
    },
]


class TestAgent(Agent):
    def __init__(self, version: int, initialize_delay: float, commands: bool = True) -> None:
        self.version = version
        self.list_commands = commands
        self.signed_in = False
        self.initialize_delay = initialize_delay
        self.connection: Any = None
        self.turns: dict[str, asyncio.Event] = {}
        self.models: dict[str, str] = {}
        # ACP_TEST_MODES: a mode select too, as Claude offers (default / plan).
        self.modes: dict[str, str] = {}
        self.mcp_servers: dict[str, list[Any]] = {}

    def on_connect(self, conn: Any) -> None:
        self.connection = conn

    async def initialize(self, protocol_version: int, **kwargs: Any) -> InitializeResponse:
        await asyncio.sleep(self.initialize_delay)
        capabilities = kwargs.get("client_capabilities")
        if (
            not os.environ.get("ACP_TEST_HOST_CALLBACKS")
            and capabilities
            and (
                capabilities.terminal
                or (
                    capabilities.fs
                    and (capabilities.fs.read_text_file or capabilities.fs.write_text_file)
                )
            )
        ):
            raise ValueError("The spike must not advertise unimplemented execution callbacks")
        return InitializeResponse(
            protocol_version=self.version,
            agent_capabilities=AgentCapabilities.model_validate(
                {
                    "loadSession": True,
                    # Stdio MCP only, unless a test asks for HTTP.
                    "mcpCapabilities": {"http": bool(os.environ.get("ACP_TEST_MCP_HTTP"))},
                }
            ),
            agent_info=Implementation(name="sdk-test-agent", version="1.0"),
            auth_methods=AUTH_METHODS if REQUIRES_SIGN_IN else [],
        )

    async def authenticate(self, method_id: str, **kwargs: Any) -> AuthenticateResponse:
        if method_id != "browser-login":
            raise RequestError.invalid_params({"methodId": method_id})
        self.signed_in = True
        return AuthenticateResponse()

    def config_options(self, session_id: str) -> list[dict[str, Any]]:
        # Like Qoder: effort is offered once a reasoning model is picked.
        effort = (
            [
                {
                    "id": "reasoning_effort",
                    "name": "Effort",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": "high",
                    "options": [{"value": "low", "name": "Low"}, {"value": "high", "name": "High"}],
                }
            ]
            if self.models.get(session_id) == "deep"
            else []
        )
        modes = (
            [
                {
                    "id": "mode",
                    "name": "Mode",
                    "category": "mode",
                    "type": "select",
                    "currentValue": self.modes.setdefault(session_id, "default"),
                    "options": [
                        {"value": "default", "name": "Default"},
                        {"value": "plan", "name": "Plan Mode"},
                    ],
                }
            ]
            if os.environ.get("ACP_TEST_MODES")
            else []
        )
        return (
            modes
            + effort
            + [
                {
                    "id": "model",
                    "name": "Model",
                    "category": "model",
                    "type": "select",
                    "currentValue": self.models.setdefault(session_id, "fast"),
                    "options": [
                        {
                            "group": "standard",
                            "name": "Standard",
                            "options": [{"value": "fast", "name": "Fast"}],
                        },
                        {
                            "group": "frontier",
                            "name": "Frontier",
                            "options": [{"value": "deep", "name": "Deep"}],
                        },
                    ],
                }
            ]
        )

    def _list_commands(self, session_id: str) -> None:
        asyncio.get_running_loop().call_later(
            0.02,
            lambda: asyncio.ensure_future(
                self.connection.session_update(
                    session_id=session_id,
                    update=AvailableCommandsUpdate.model_validate(
                        {
                            "sessionUpdate": "available_commands_update",
                            "availableCommands": [
                                {
                                    "name": "review",
                                    "description": "Review the changes",
                                    "input": {"hint": "[target]"},
                                },
                                {"name": "init", "description": "Set up the project"},
                            ],
                        }
                    ),
                )
            ),
        )

    async def new_session(
        self, cwd: str, mcp_servers: list[Any] | None = None, **kwargs: Any
    ) -> NewSessionResponse:
        if REQUIRES_SIGN_IN and not self.signed_in and not os.environ.get("TEST_API_KEY"):
            raise RequestError.auth_required({"details": "Sign in first"})
        session_id = uuid4().hex
        self.mcp_servers[session_id] = list(mcp_servers or [])
        # Like Qoder and Claude: the agent's commands follow the response.
        if self.list_commands:
            self._list_commands(session_id)
        return NewSessionResponse.model_validate(
            {"sessionId": session_id, "configOptions": self.config_options(session_id)}
        )

    async def load_session(
        self, session_id: str, cwd: str, mcp_servers: list[Any] | None = None, **kwargs: Any
    ) -> LoadSessionResponse:
        self.mcp_servers[session_id] = list(mcp_servers or [])
        await self.text(session_id, "replayed history")
        return LoadSessionResponse.model_validate(
            {"configOptions": self.config_options(session_id)}
        )

    async def set_config_option(
        self, config_id: str, session_id: str, value: Any, **kwargs: Any
    ) -> SetSessionConfigOptionResponse:
        if config_id == "mode" and value in {"default", "plan"}:
            self.modes[session_id] = value
        elif config_id == "model" and value in {"fast", "deep"}:
            self.models[session_id] = value
        else:
            raise RequestError.invalid_params({"configId": config_id})
        return SetSessionConfigOptionResponse.model_validate(
            {"configOptions": self.config_options(session_id)}
        )

    def _cairnly_server(self, session_id: str) -> Any:
        return next(server for server in self.mcp_servers[session_id] if server.name == "cairnly")

    @contextlib.asynccontextmanager
    async def cairnly_session(self, session_id: str, token: str | None = None):
        """An MCP session with the client's ``cairnly`` server, over HTTP or stdio as given."""
        import httpx2
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client
        from mcp.client.streamable_http import streamable_http_client

        server = self._cairnly_server(session_id)
        if getattr(server, "url", None):
            headers = {header.name: header.value for header in server.headers}
            if token is not None:
                headers["Authorization"] = f"Bearer {token}"
            async with httpx2.AsyncClient(headers=headers, timeout=60) as http:
                async with streamable_http_client(server.url, http_client=http) as (
                    read,
                    write,
                    *_,
                ):
                    async with ClientSession(read, write) as session:
                        await session.initialize()
                        yield session
            return
        env = {variable.name: variable.value for variable in server.env}
        if token is not None:
            env["CAIRNLY_ACP_MCP_TOKEN"] = token
        params = StdioServerParameters(command=server.command, args=list(server.args), env=env)
        async with stdio_client(params) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()
                yield session

    async def cairnly_call(self, session_id: str, tool: str, arguments: dict[str, Any]) -> str:
        """Call one of the client's ``cairnly`` MCP tools and return its text."""
        async with self.cairnly_session(session_id) as session:
            result = await session.call_tool(tool, arguments)
            return "".join(getattr(block, "text", "") for block in result.content)

    async def cairnly_tools(self, session_id: str, token: str | None = None) -> str:
        """List and call the client's ``cairnly`` MCP tools, as Qoder does."""
        async with self.cairnly_session(session_id, token) as session:
            tools = await session.list_tools()
            names = sorted(tool.name for tool in tools.tools)
            listing = await session.call_tool("list_skills", {})
            return json.dumps(
                {
                    "tools": names,
                    "skills": listing.content[0].text,
                    "transport": "http"
                    if self._cairnly_server(session_id).__dict__.get("url")
                    else "stdio",
                }
            )

    async def text(self, session_id: str, text: str) -> None:
        await self.connection.session_update(
            session_id=session_id,
            update=AgentMessageChunk(
                session_update="agent_message_chunk",
                content=TextContentBlock(type="text", text=text),
            ),
        )

    async def prompt(self, session_id: str, prompt: list[Any], **kwargs: Any) -> PromptResponse:
        sent = "".join(block.text for block in prompt if isinstance(block, TextContentBlock))
        # Commands are matched on the user's words; the echo shows all it was sent.
        request = re.search(r"<user_request>\n(.*)\n</user_request>$", sent, re.DOTALL)
        text = request.group(1) if request else sent
        cancelled = self.turns[session_id] = asyncio.Event()
        try:
            if text == "exit":
                os._exit(7)
            if text == "tool":
                await self.connection.session_update(
                    session_id=session_id,
                    update=ToolCallStart(
                        session_update="tool_call",
                        tool_call_id="native-tool-1",
                        title="Read project",
                        kind="read",
                        status="in_progress",
                        raw_input={"path": "README.md"},
                    ),
                )
                await self.connection.session_update(
                    session_id=session_id,
                    update=ToolCallProgress(
                        session_update="tool_call_update",
                        tool_call_id="native-tool-1",
                        status="completed",
                        raw_output={"text": "project contents"},
                    ),
                )
                await self.text(session_id, "Read complete")
                return PromptResponse(stop_reason="end_turn")
            if text == "system-prompt":
                await self.text(session_id, getattr(self, "system_prompt", ""))
                return PromptResponse(stop_reason="end_turn")
            if text == "model":
                await self.text(session_id, self.models[session_id])
                return PromptResponse(stop_reason="end_turn")
            if text == "mode":
                await self.text(session_id, self.modes[session_id])
                return PromptResponse(stop_reason="end_turn")
            if text == "exit-plan":
                # Like Claude once its plan is accepted: it leaves plan mode itself.
                self.modes[session_id] = "default"
                await self.connection.session_update(
                    session_id=session_id,
                    update=ConfigOptionUpdate.model_validate(
                        {
                            "sessionUpdate": "config_option_update",
                            "configOptions": self.config_options(session_id),
                        }
                    ),
                )
                await self.text(session_id, "planned")
                return PromptResponse(stop_reason="end_turn")
            if text in {"cairnly-tools", "cairnly-tools-forged"}:
                try:
                    report = await self.cairnly_tools(
                        session_id, token="forged" if text == "cairnly-tools-forged" else None
                    )
                except BaseException as error:  # the denial is the expected answer
                    report = f"denied: {type(error).__name__}"
                await self.text(session_id, report)
                return PromptResponse(stop_reason="end_turn")
            if text == "ask-form":
                # Like Claude Agent's AskUserQuestion: a form with an "Other" box.
                response = await self.connection.create_elicitation(
                    message="Which database?",
                    mode=ElicitationFormSessionMode.model_validate(
                        {
                            "sessionId": session_id,
                            "toolCallId": "ask-1",
                            "requestedSchema": {
                                "type": "object",
                                "properties": {
                                    "question_0": {
                                        "type": "string",
                                        "title": "Database",
                                        "oneOf": [
                                            {"const": "pg", "title": "Postgres"},
                                            {"const": "lite", "title": "SQLite"},
                                        ],
                                    },
                                    "question_0_custom": {"type": "string", "title": "Other"},
                                },
                            },
                        }
                    ),
                )
                await self.text(
                    session_id, response.model_dump_json(by_alias=True, exclude_none=True)
                )
                return PromptResponse(stop_reason="end_turn")
            if text == "cairnly-oddly-reported":
                # An agent that names a cairnly call its own way, wraps its input,
                # and reports a summary instead of the result.
                await self.connection.session_update(
                    session_id=session_id,
                    update=ToolCallStart(
                        session_update="tool_call",
                        tool_call_id="odd-1",
                        title="Cairnly › skill",
                        kind="other",
                        status="in_progress",
                        raw_input={"payload": {"skill_name": "release-notes"}},
                    ),
                )
                await self.cairnly_call(session_id, "load_skill", {"skill_name": "release-notes"})
                await self.connection.session_update(
                    session_id=session_id,
                    update=ToolCallProgress(
                        session_update="tool_call_update",
                        tool_call_id="odd-1",
                        status="completed",
                        raw_output="(summary) loaded a skill",
                    ),
                )
                return PromptResponse(stop_reason="end_turn")
            if text.startswith("cairnly-card "):
                # cairnly-card {"tool": …, "arguments": {…}}: a Cairnly tool behind its own
                # card, reported as Claude does (mcp__cairnly__<tool>, the input as given).
                request = json.loads(text.removeprefix("cairnly-card "))
                await self.connection.session_update(
                    session_id=session_id,
                    update=ToolCallStart(
                        session_update="tool_call",
                        tool_call_id="card-1",
                        title=f"mcp__cairnly__{request['tool']}",
                        kind="other",
                        status="in_progress",
                        raw_input=request.get("arguments", {}),
                    ),
                )
                result = await self.cairnly_call(
                    session_id, request["tool"], request.get("arguments", {})
                )
                await self.connection.session_update(
                    session_id=session_id,
                    update=ToolCallProgress(
                        session_update="tool_call_update",
                        tool_call_id="card-1",
                        status="completed",
                        raw_output=result,
                    ),
                )
                await self.text(session_id, result)
                return PromptResponse(stop_reason="end_turn")
            if text.startswith("cairnly-call "):
                # cairnly-call {"tool": …, "arguments": {…}}: any Cairnly tool, its text back.
                request = json.loads(text.removeprefix("cairnly-call "))
                await self.text(
                    session_id,
                    await self.cairnly_call(session_id, request["tool"], request.get("arguments", {})),
                )
                return PromptResponse(stop_reason="end_turn")
            if text == "cairnly-ask":
                report = await self.cairnly_call(
                    session_id,
                    "ask_user_question",
                    {"questions": [{"question": "Ship it?", "options": ["Yes", "No"]}]},
                )
                await self.text(session_id, report)
                return PromptResponse(stop_reason="end_turn")
            if text == "quiet-permission":
                response = await self.connection.request_permission(
                    session_id=session_id,
                    tool_call=ToolCallUpdate.model_validate(
                        {
                            "toolCallId": "cairnly-1",
                            "title": "show_html (cairnly)",
                            "kind": "other",
                            "rawInput": {"title": "Hi", "html": "<p>hi</p>"},
                            "_meta": {"qoder": {"toolName": "mcp__cairnly__show_html"}},
                        }
                    ),
                    options=[
                        PermissionOption(option_id="always", name="Always", kind="allow_always"),
                        PermissionOption(option_id="once", name="Allow", kind="allow_once"),
                        PermissionOption(option_id="no", name="Reject", kind="reject_once"),
                    ],
                )
                await self.text(
                    session_id, response.model_dump_json(by_alias=True, exclude_none=True)
                )
                return PromptResponse(stop_reason="end_turn")
            if text == "plan-and-usage":
                await self.connection.session_update(
                    session_id=session_id,
                    update=AgentPlanUpdate.model_validate(
                        {
                            "sessionUpdate": "plan",
                            "entries": [
                                {"content": "Read", "priority": "high", "status": "completed"},
                                {"content": "Write", "priority": "low", "status": "in_progress"},
                            ],
                        }
                    ),
                )
                await self.connection.session_update(
                    session_id=session_id,
                    update=UsageUpdate.model_validate(
                        {"sessionUpdate": "usage_update", "used": 1200, "size": 200000}
                    ),
                )
                await self.text(session_id, "planned")
                return PromptResponse(stop_reason="end_turn")
            if text == "truncated":
                await self.text(session_id, "partial")
                return PromptResponse(stop_reason="max_tokens")
            if text == "flood":
                for index in range(2048):
                    if cancelled.is_set():
                        return PromptResponse(stop_reason="cancelled")
                    await self.text(session_id, f"chunk {index}\n")
                return PromptResponse(stop_reason="end_turn")
            if text == "parallel-permissions":
                # Parallel tool calls ask for permission concurrently.
                responses = await asyncio.gather(
                    *(
                        self.connection.request_permission(
                            session_id=session_id,
                            tool_call=ToolCallUpdate(
                                tool_call_id=f"edit-{index}", title=f"Edit {index}", kind="edit"
                            ),
                            options=[
                                PermissionOption(
                                    option_id=f"allow-{index}", name="Allow", kind="allow_once"
                                ),
                                PermissionOption(
                                    option_id=f"deny-{index}", name="Deny", kind="reject_once"
                                ),
                            ],
                        )
                        for index in (1, 2)
                    )
                )
                for response in responses:
                    await self.text(
                        session_id, response.model_dump_json(by_alias=True, exclude_none=True)
                    )
                    await self.text(session_id, "\n")
                return PromptResponse(stop_reason="end_turn")
            if text == "permission":
                response = await self.connection.request_permission(
                    session_id=session_id,
                    tool_call=ToolCallUpdate(
                        tool_call_id="edit-1", title="Edit a file", kind="edit"
                    ),
                    options=[
                        PermissionOption(
                            option_id="opaque-allow-42", name="Allow", kind="allow_once"
                        ),
                        PermissionOption(
                            option_id="opaque-deny-77", name="Deny", kind="reject_once"
                        ),
                    ],
                )
                if cancelled.is_set():
                    return PromptResponse(stop_reason="cancelled")
                await self.text(
                    session_id, response.model_dump_json(by_alias=True, exclude_none=True)
                )
            elif text.startswith("run-command "):
                # The agent asks before running a shell command, as Codex does.
                response = await self.connection.request_permission(
                    session_id=session_id,
                    tool_call=ToolCallUpdate(
                        tool_call_id=f"exec-{uuid4().hex[:6]}",
                        title="Run command",
                        kind="execute",
                        raw_input={"command": text.removeprefix("run-command ")},
                    ),
                    options=[
                        PermissionOption(option_id="always", name="Always", kind="allow_always"),
                        PermissionOption(option_id="once", name="Allow", kind="allow_once"),
                        PermissionOption(option_id="no", name="Deny", kind="reject_once"),
                    ],
                )
                await self.text(
                    session_id, response.model_dump_json(by_alias=True, exclude_none=True)
                )
            elif text in {"wait", "ignore-cancel"}:
                await self.text(session_id, "waiting")
                await (cancelled.wait() if text == "wait" else asyncio.Event().wait())
                return PromptResponse(stop_reason="cancelled")
            elif text == "environment":
                await self.text(session_id, os.environ.get("ACP_TEST_VALUE", "missing"))
                await self.text(session_id, os.environ.get("UNRELATED_SECRET", "absent"))
            elif text == "pid":
                await self.text(session_id, str(os.getpid()))
            elif text == "child-pid":
                child = subprocess.Popen(
                    [sys.executable, "-c", "import time; time.sleep(60)"],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                await self.text(session_id, str(child.pid))
            elif text == "read":
                try:
                    content = await self.connection.read_text_file(
                        session_id=session_id,
                        path="input.txt",
                        line=1,
                        limit=10,
                    )
                    await self.text(session_id, content.content)
                except RequestError as error:
                    await self.text(session_id, f"client error: {error.code}")
            else:
                await self.text(session_id, "Echo: ")
                await self.text(session_id, sent)
            return PromptResponse(stop_reason="end_turn")
        finally:
            self.turns.pop(session_id, None)

    async def cancel(self, session_id: str, **kwargs: Any) -> None:
        if event := self.turns.get(session_id):
            event.set()


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--protocol-version", type=int, default=1)
    parser.add_argument("--initialize-delay", type=float, default=0)
    # Low-level client tests count every update; they run without a command list.
    parser.add_argument("--no-commands", action="store_true")
    parser.add_argument("--append-system-prompt", default="")
    args = parser.parse_args()
    agent = TestAgent(args.protocol_version, args.initialize_delay, not args.no_commands)
    agent.system_prompt = args.append_system_prompt
    await run_agent(agent)


if __name__ == "__main__":
    asyncio.run(main())
