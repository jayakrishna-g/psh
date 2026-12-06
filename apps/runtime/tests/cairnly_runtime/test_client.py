from __future__ import annotations

import json
import queue
import sqlite3
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from cairnly_runtime import (
    AssistantMessage,
    EventMessage,
    HookInput,
    ResultMessage,
    ToolPermissionDecision,
    ToolPermissionRequest,
    CairnlyAgentOptions,
    CairnlyConfigurationError,
    CairnlyStructuredOutputError,
    CairnlyWorkerError,
    create_sdk_mcp_server,
    get_session_info,
    get_session_messages,
    list_sessions,
    query,
    rename_session,
    tag_session,
    tool,
    cairnly,
)


def sdk_echo(text: str) -> dict[str, str]:
    return {"text": text}


class _FakeStdout:
    def __init__(self, responses: queue.Queue[str]) -> None:
        self._responses = responses

    def __iter__(self):
        return self

    def __next__(self) -> str:
        line = self.readline()
        if line == "":
            raise StopIteration
        return line

    def readline(self) -> str:
        return self._responses.get(timeout=5)


class _FakeStdin:
    def __init__(self, process: _FakeProcess) -> None:
        self._process = process

    def write(self, line: str) -> None:
        request = json.loads(line)
        self._process.requests.append(request)
        command = request["command"]
        if command == "initialize":
            data = {"chat_id": "chat-1"}
        elif command == "prompt":
            if self._process.block_prompt:
                return
            if request["prompt"] == "worker exits":
                self._process.returncode = 17
                self._process.responses.put("")
                return
            if request["prompt"] == "needs approval":
                self._process.responses.put(
                    json.dumps(
                        {
                            "ok": True,
                            "approval_request": {
                                "type": "approval_request",
                                "request_id": "approval-1",
                                "tool_calls": [
                                    {
                                        "tool_call_id": "call-1",
                                        "tool_name": "write_file",
                                        "args": {"path": "approved.txt"},
                                        "reason": "write requires approval",
                                    }
                                ],
                            },
                        }
                    )
                    + "\n"
                )
                return
            if "Return only valid JSON" in request["prompt"]:
                data = {
                    "chat_id": "chat-1",
                    "text": '```json\n{"ok": true, "count": 2}\n```',
                    "events": [
                        {
                            "type": "text_delta",
                            "text": '```json\n{"ok": true, "count": 2}\n```',
                        }
                    ],
                    "usage": {"type": "usage", "input_tokens": 1, "output_tokens": 2},
                    "committed_message_id": "assistant-1",
                    "user_message_id": "user-1",
                }
                self._process.responses.put(json.dumps({"ok": True, "data": data}) + "\n")
                return
            data = {
                "chat_id": "chat-1",
                "text": "review complete",
                "events": [
                    {"type": "text_delta", "text": "review complete"},
                    {
                        "type": "tool_call",
                        "name": "read_file",
                        "call_id": "call-1",
                    },
                    {
                        "type": "tool_result",
                        "name": "read_file",
                        "call_id": "call-1",
                        "output": "ok",
                    },
                ],
                "usage": {"type": "usage", "input_tokens": 1, "output_tokens": 2},
                "committed_message_id": "assistant-1",
                "user_message_id": "user-1",
            }
        elif command == "prompt_stream":
            if request["prompt"] == "needs approval":
                self._process.responses.put(
                    json.dumps(
                        {
                            "ok": True,
                            "approval_request": {
                                "type": "approval_request",
                                "request_id": "approval-1",
                                "tool_calls": [
                                    {
                                        "tool_call_id": "call-1",
                                        "tool_name": "write_file",
                                        "args": {"path": "approved.txt"},
                                    }
                                ],
                            },
                        }
                    )
                    + "\n"
                )
                return
            events = [
                {"type": "text_delta", "text": "review "},
                {"type": "usage", "input_tokens": 1, "output_tokens": 2},
                {"type": "tool_call", "name": "read_file", "call_id": "call-1"},
                {
                    "type": "tool_result",
                    "name": "read_file",
                    "call_id": "call-1",
                    "output": "ok",
                },
                {
                    "type": "committed_message",
                    "message": {
                        "message_id": "assistant-1",
                        "content": "review complete",
                    },
                    "user_message": {"message_id": "user-1"},
                },
            ]
            for event in events:
                self._process.responses.put(
                    json.dumps({"ok": True, "event": event}) + "\n"
                )
            data = {
                "chat_id": "chat-1",
                "text": "review complete",
                "events": events,
                "usage": {"type": "usage", "input_tokens": 1, "output_tokens": 2},
                "committed_message_id": "assistant-1",
                "user_message_id": "user-1",
            }
        elif command == "set_mode":
            data = {"chat_id": "chat-1"}
        elif command == "set_model":
            data = {"chat_id": "chat-1", "model": request["model"]}
        elif command == "toggle_mcp_server":
            data = {
                "chat_id": "chat-1",
                "disabled_mcp_server_ids": []
                if request["enabled"]
                else [request["server_id"]],
            }
        elif command == "server_info":
            data = {
                "chat_id": "chat-1",
                "workspace_id": "workspace-1",
                "mode": "full_access",
                "model": "model-2",
                "interactive_approvals": False,
            }
        elif command == "reset_session":
            data = {"chat_id": "chat-2"}
        elif command == "approval_response":
            data = {
                "chat_id": "chat-1",
                "text": "approved",
                "events": [
                    {
                        "type": "approval_request",
                        "request_id": request["request_id"],
                        "tool_calls": [
                            {
                                "tool_call_id": "call-1",
                                "tool_name": "write_file",
                                "args": {"path": "approved.txt"},
                            }
                        ],
                    },
                    {"type": "text_delta", "text": "approved"},
                ],
                "usage": {"type": "usage", "input_tokens": 1, "output_tokens": 1},
                "committed_message_id": "assistant-1",
                "user_message_id": "user-1",
            }
        elif command == "close":
            data = {"closed": True}
        else:
            self._process.responses.put(
                json.dumps({"ok": False, "error": {"message": "bad command"}}) + "\n"
            )
            return
        self._process.responses.put(json.dumps({"ok": True, "data": data}) + "\n")

    def flush(self) -> None:
        pass


class _FakeProcess:
    def __init__(self) -> None:
        self.requests: list[dict] = []
        self.responses: queue.Queue[str] = queue.Queue()
        self.stdin = _FakeStdin(self)
        self.stdout = _FakeStdout(self.responses)
        self.returncode = None
        self.terminated = False
        self.block_prompt = False

    def poll(self):
        return self.returncode

    def terminate(self) -> None:
        self.terminated = True
        self.returncode = 0

    def wait(self, timeout=None):
        self.returncode = 0
        return 0

    def kill(self) -> None:
        self.returncode = -9


def test_cairnly_requires_strict_public_mode(tmp_path: Path) -> None:
    with pytest.raises(CairnlyConfigurationError):
        cairnly(
            workspace=tmp_path,
            mode="dangerous-edit",
            model="m",
            api_key="cairnly_sk_test.secret",
        )


def test_cairnly_uses_env_fallbacks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CAIRNLY_LLM_ID", "env-model")
    monkeypatch.setenv("CAIRNLY_API_KEY", "env-api-key")

    agent = cairnly(workspace=tmp_path)

    assert agent.model == "env-model"
    assert agent.api_key == "env-api-key"
    agent.close()


def test_cairnly_accepts_api_key_auth(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("CAIRNLY_LLM_ID", "env-model")
    monkeypatch.setenv("CAIRNLY_API_KEY", "env-api-key")

    agent = cairnly(workspace=tmp_path)

    assert agent.api_key == "env-api-key"
    agent.close()


def test_prompt_sends_api_key_to_worker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = _FakeProcess()
    monkeypatch.setattr("subprocess.Popen", lambda *args, **kwargs: fake)

    agent = cairnly(
        workspace=tmp_path,
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
    )
    agent.prompt("review")
    agent.close()

    assert fake.requests[0]["command"] == "initialize"
    assert fake.requests[0]["api_key"] == "cairnly_sk_test.secret"
    assert "session_token" not in fake.requests[0]


def test_worker_uses_api_key_directly_as_bearer_token(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import cairnly_runtime._worker as worker_mod

    class _FakeAuth:
        def __init__(self) -> None:
            self.payloads: list[dict] = []

        async def save_auth_payload(self, payload: dict) -> None:
            self.payloads.append(payload)

    class _FakeWorkspaceStore:
        async def upsert(self, *_args, **_kwargs):
            return SimpleNamespace(id="workspace-1")

    class _FakeChatRepository:
        async def create_chat(self, **kwargs):
            return SimpleNamespace(
                chat_id="chat-1",
                user_id=kwargs.get("user_id") or "sdk-user",
            )

    class _FakeStore:
        async def update_chat(self, *_args, **_kwargs) -> None:
            return None

    class _FakeManager:
        def __init__(self, *_args, **_kwargs) -> None:
            self.auth = _FakeAuth()
            self.workspace_store = _FakeWorkspaceStore()
            self.chat_repository = _FakeChatRepository()
            self.store = _FakeStore()

    async def fake_init_db(*_args, **_kwargs):
        return object(), object()

    async def fake_open_db(*_args, **_kwargs):
        return object()

    monkeypatch.setattr(worker_mod, "init_db", fake_init_db)
    monkeypatch.setattr(worker_mod, "open_db", fake_open_db)
    monkeypatch.setattr(worker_mod, "SessionManager", _FakeManager)

    state = worker_mod.WorkerState()
    result = __import__("asyncio").run(
        state.initialize(
            {
                "workspace": str(tmp_path),
                "data_dir": str(tmp_path / "data"),
                "mode": "edit",
                "model": "model-1",
                "api_key": "cairnly_sk_test.secret",
            }
        )
    )

    assert result == {"chat_id": "chat-1"}
    assert state.manager is not None
    assert state.manager.auth.payloads == [{"access_token": "cairnly_sk_test.secret"}]


def test_prompt_lazily_starts_worker_and_returns_result(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = _FakeProcess()
    monkeypatch.setattr("subprocess.Popen", lambda *args, **kwargs: fake)

    agent = cairnly(
        workspace=tmp_path,
        mode="full_access",
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
    )
    result = agent.prompt("review")
    agent.set_mode("read")
    agent.set_model("model-2")
    disabled_servers = agent.toggle_mcp_server("slow-server", enabled=False)
    server_info = agent.get_server_info()
    new_chat_id = agent.reset_session()
    agent.close()

    assert result.text == "review complete"
    assert result.chat_id == "chat-1"
    assert result.committed_message_id == "assistant-1"
    assert new_chat_id == "chat-2"
    assert [request["command"] for request in fake.requests] == [
        "initialize",
        "prompt",
        "set_mode",
        "set_model",
        "toggle_mcp_server",
        "server_info",
        "reset_session",
        "close",
    ]
    assert fake.requests[0]["mode"] == "full_access"
    assert fake.requests[0]["api_key"] == "cairnly_sk_test.secret"
    assert "session_token" not in fake.requests[0]
    assert fake.requests[0]["interactive_approvals"] is False
    assert fake.requests[2]["mode"] == "read"
    assert fake.requests[3]["model"] == "model-2"
    assert disabled_servers == ["slow-server"]
    assert server_info["workspace_id"] == "workspace-1"
    assert server_info["model"] == "model-2"


def test_prompt_defaults_to_no_sdk_timeout(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    agent = cairnly(
        workspace=tmp_path,
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
    )
    seen: list[tuple[str, float | None]] = []

    def fake_ensure_initialized(*, timeout: float | None) -> None:
        seen.append(("initialize", timeout))

    def fake_request(_payload: dict, *, timeout: float | None) -> dict:
        seen.append(("prompt", timeout))
        return {
            "chat_id": "chat-1",
            "text": "done",
            "events": [],
            "usage": {},
        }

    monkeypatch.setattr(agent, "_ensure_initialized", fake_ensure_initialized)
    monkeypatch.setattr(agent, "_request", fake_request)

    result = agent.prompt("review")
    agent.close()

    assert result.text == "done"
    assert seen == [("initialize", None), ("prompt", None)]


def test_prompt_can_opt_into_sdk_timeout(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    agent = cairnly(
        workspace=tmp_path,
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
    )
    seen: list[tuple[str, float | None]] = []

    def fake_ensure_initialized(*, timeout: float | None) -> None:
        seen.append(("initialize", timeout))

    def fake_request(_payload: dict, *, timeout: float | None) -> dict:
        seen.append(("prompt", timeout))
        return {
            "chat_id": "chat-1",
            "text": "done",
            "events": [],
            "usage": {},
        }

    monkeypatch.setattr(agent, "_ensure_initialized", fake_ensure_initialized)
    monkeypatch.setattr(agent, "_request", fake_request)

    result = agent.prompt("review", timeout=30)
    agent.close()

    assert result.text == "done"
    assert seen == [("initialize", 30), ("prompt", 30)]


def test_force_close_unblocks_pending_prompt(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake = _FakeProcess()
    fake.block_prompt = True
    monkeypatch.setattr("subprocess.Popen", lambda *args, **kwargs: fake)

    agent = cairnly(
        workspace=tmp_path,
        mode="full_access",
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
    )
    done = threading.Event()

    def run_prompt() -> None:
        with pytest.raises(CairnlyWorkerError, match="force-closed"):
            agent.prompt("review")
        done.set()

    thread = threading.Thread(target=run_prompt)
    thread.start()
    deadline = time.monotonic() + 2
    while len(fake.requests) < 2 and time.monotonic() < deadline:
        time.sleep(0.01)

    assert [request["command"] for request in fake.requests] == ["initialize", "prompt"]

    agent.close(force=True)
    thread.join(timeout=2)

    assert done.is_set() is True
    assert thread.is_alive() is False
    assert fake.terminated is True
    assert fake.requests[-1]["command"] == "prompt"


def test_prompt_raises_when_worker_stdout_closes_without_timeout(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fake = _FakeProcess()
    monkeypatch.setattr("subprocess.Popen", lambda *args, **kwargs: fake)

    agent = cairnly(
        workspace=tmp_path,
        mode="full_access",
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
    )
    done = threading.Event()
    errors: list[BaseException] = []

    def run_prompt() -> None:
        try:
            agent.prompt("worker exits")
        except BaseException as exc:
            errors.append(exc)
        finally:
            done.set()

    thread = threading.Thread(target=run_prompt)
    thread.start()
    thread.join(timeout=2)
    agent.close(force=True)

    assert done.is_set() is True
    assert thread.is_alive() is False
    assert len(errors) == 1
    assert isinstance(errors[0], CairnlyWorkerError)
    assert str(errors[0]) == "Cairnly worker stdout closed with code 17."


def test_permission_callback_answers_runtime_approval(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = _FakeProcess()
    monkeypatch.setattr("subprocess.Popen", lambda *args, **kwargs: fake)
    seen: list[ToolPermissionRequest] = []

    def decide(request: ToolPermissionRequest) -> ToolPermissionDecision:
        seen.append(request)
        return ToolPermissionDecision(approved=True, persist=True)

    agent = cairnly(
        workspace=tmp_path,
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
        permission_callback=decide,
    )
    result = agent.prompt("needs approval")
    agent.close()

    assert result.text == "approved"
    assert fake.requests[0]["interactive_approvals"] is True
    approval_response = fake.requests[2]
    assert approval_response["command"] == "approval_response"
    assert approval_response["request_id"] == "approval-1"
    assert approval_response["decisions"] == {
        "call-1": {"approved": True, "persist": True}
    }
    assert seen[0].tool_name == "write_file"
    assert seen[0].args == {"path": "approved.txt"}
    assert seen[0].reason == "write requires approval"


def test_prompt_json_adds_schema_instruction_and_parses_fenced_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = _FakeProcess()
    monkeypatch.setattr("subprocess.Popen", lambda *args, **kwargs: fake)

    agent = cairnly(
        workspace=tmp_path,
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
    )
    parsed = agent.prompt_json(
        "Return the result.",
        schema={
            "type": "object",
            "properties": {"ok": {"type": "boolean"}},
            "required": ["ok"],
        },
    )
    agent.close()

    assert parsed == {"ok": True, "count": 2}
    assert "Return only valid JSON" in fake.requests[1]["prompt"]
    assert '"required": ["ok"]' in fake.requests[1]["prompt"]


def test_structured_output_error_is_public() -> None:
    assert issubclass(CairnlyStructuredOutputError, Exception)


def test_stream_prompt_invokes_hooks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = _FakeProcess()
    monkeypatch.setattr("subprocess.Popen", lambda *args, **kwargs: fake)
    seen: list[tuple[str, str | None, str | None]] = []

    def record(payload: HookInput) -> None:
        seen.append((payload.hook_event, payload.event_type, payload.tool_name))

    agent = cairnly(
        workspace=tmp_path,
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
        hooks={
            "SessionStart": record,
            "UserPromptSubmit": record,
            "Event": record,
            "tool_call": record,
            "PreToolUse": record,
            "PostToolUse": record,
            "Stop": record,
        },
    )
    list(agent.stream_prompt("review"))
    agent.close()

    assert seen[0] == ("SessionStart", None, None)
    assert seen[1] == ("UserPromptSubmit", None, None)
    assert ("Event", "tool_call", "read_file") in seen
    assert ("tool_call", "tool_call", "read_file") in seen
    assert ("PreToolUse", "tool_call", "read_file") in seen
    assert ("PostToolUse", "tool_result", "read_file") in seen
    assert seen[-1] == ("Stop", None, None)


def test_prompt_invokes_result_hooks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = _FakeProcess()
    monkeypatch.setattr("subprocess.Popen", lambda *args, **kwargs: fake)
    seen: list[str] = []

    def record(payload: HookInput) -> None:
        seen.append(payload.hook_event)

    agent = cairnly(
        workspace=tmp_path,
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
        hooks={"UserPromptSubmit": record, "PreToolUse": record, "Stop": record},
    )
    agent.prompt("review")
    agent.close()

    assert seen == ["UserPromptSubmit", "PreToolUse", "Stop"]


def test_sdk_mcp_servers_generate_runtime_mcp_config(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = _FakeProcess()
    monkeypatch.setattr("subprocess.Popen", lambda *args, **kwargs: fake)
    base_mcp = tmp_path / "base-mcp.json"
    base_mcp.write_text(
        json.dumps({"mcpServers": {"existing": {"url": "https://mcp.example.test"}}}),
        encoding="utf-8",
    )
    sdk_tool = tool(
        "echo",
        "Echo text",
        {"type": "object", "properties": {"text": {"type": "string"}}},
    )(sdk_echo)
    sdk_server = create_sdk_mcp_server(
        name="SDK Tools",
        alias="sdk-tools",
        tools=[sdk_tool],
        env={"SDK_TOKEN": "secret"},
    )

    agent = cairnly(
        workspace=tmp_path,
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
        mcp_config_path=base_mcp,
        sdk_mcp_servers=[sdk_server],
    )
    agent.prompt("review")
    agent.close()

    generated_path = Path(fake.requests[0]["mcp_config_path"])
    generated = json.loads(generated_path.read_text(encoding="utf-8"))
    servers = generated["mcpServers"]
    assert set(servers) == {"existing", "sdk-tools"}
    entry = servers["sdk-tools"]
    assert entry["args"][0:2] == ["-m", "cairnly_runtime.sdk_mcp_server"]
    assert entry["required"] is True
    assert entry["env"]["SDK_TOKEN"] == "secret"
    assert str(tmp_path) in entry["env"]["PYTHONPATH"]

    manifest = json.loads(Path(entry["args"][2]).read_text(encoding="utf-8"))
    assert manifest["name"] == "SDK Tools"
    assert manifest["tools"][0]["name"] == "echo"
    assert manifest["tools"][0]["import_path"].endswith(":sdk_echo")


def test_sdk_tool_rejects_nested_functions() -> None:
    def nested_tool() -> str:
        return "nope"

    with pytest.raises(CairnlyConfigurationError, match="top-level importable"):
        tool("nested")(nested_tool)


def test_async_hooks_are_rejected_in_sync_sdk(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = _FakeProcess()
    monkeypatch.setattr("subprocess.Popen", lambda *args, **kwargs: fake)

    async def async_hook(_payload: HookInput) -> None:
        return None

    agent = cairnly(
        workspace=tmp_path,
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
        hooks={"UserPromptSubmit": async_hook},
    )
    with pytest.raises(CairnlyConfigurationError, match="synchronous callables"):
        list(agent.stream_prompt("review"))
    agent.close()


async def test_query_yields_typed_messages_and_closes_worker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = _FakeProcess()
    monkeypatch.setattr("subprocess.Popen", lambda *args, **kwargs: fake)

    messages = [
        message
        async for message in query(
            prompt="review",
            options=CairnlyAgentOptions(
                workspace=tmp_path,
                mode="full_access",
                model="model-1",
                api_key="cairnly_sk_test.secret",
                data_dir=tmp_path / "data",
            ),
        )
    ]

    assert isinstance(messages[0], AssistantMessage)
    assert messages[0].content[0].text == "review "
    assert isinstance(messages[1], EventMessage)
    assert messages[1].event_type == "usage"
    assert isinstance(messages[-1], ResultMessage)
    assert messages[-1].result == "review complete"
    assert messages[-1].prompt_result is not None
    assert messages[-1].prompt_result.chat_id == "chat-1"
    assert [request["command"] for request in fake.requests] == [
        "initialize",
        "prompt_stream",
        "close",
    ]


def test_stream_prompt_yields_live_messages(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake = _FakeProcess()
    monkeypatch.setattr("subprocess.Popen", lambda *args, **kwargs: fake)

    agent = cairnly(
        workspace=tmp_path,
        mode="full_access",
        model="model-1",
        api_key="cairnly_sk_test.secret",
        data_dir=tmp_path / "data",
    )

    messages = list(agent.stream_prompt("review"))
    agent.close()

    assert isinstance(messages[0], AssistantMessage)
    assert messages[0].content[0].text == "review "
    assert isinstance(messages[1], EventMessage)
    assert messages[1].event_type == "usage"
    assert isinstance(messages[-1], ResultMessage)
    assert messages[-1].prompt_result is not None
    assert messages[-1].prompt_result.committed_message_id == "assistant-1"
    assert [request["command"] for request in fake.requests] == [
        "initialize",
        "prompt_stream",
        "close",
    ]


def test_sdk_owned_temp_dir_is_removed_on_close(tmp_path: Path) -> None:
    agent = cairnly(workspace=tmp_path, model="m", api_key="cairnly_sk_test.secret")
    data_dir = agent._data_dir

    assert data_dir.exists()
    agent.close()
    assert not data_dir.exists()


def test_session_helpers_read_runtime_data_dir(tmp_path: Path) -> None:
    data_dir = tmp_path / "data"
    chat_dir = data_dir / "workspaces" / "workspace-1" / "chats" / "chat-1"
    chat_dir.mkdir(parents=True)
    db = sqlite3.connect(data_dir / "cairnly.db")
    try:
        db.executescript(
            """
            CREATE TABLE workspace (
                id TEXT PRIMARY KEY,
                workspace_root TEXT NOT NULL,
                workspace_key TEXT,
                cwd TEXT,
                client_context TEXT NOT NULL,
                mcp_config_path TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                last_accessed_at TEXT NOT NULL
            );
            CREATE TABLE chat (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                workspace_id TEXT,
                title TEXT,
                status TEXT NOT NULL,
                is_pinned INTEGER NOT NULL,
                metadata TEXT NOT NULL,
                extra TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE chat_segment (
                chat_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                path TEXT NOT NULL,
                first_line_kind TEXT NOT NULL,
                context_info TEXT,
                is_active INTEGER,
                created_at TEXT NOT NULL,
                PRIMARY KEY (chat_id, seq)
            );
            """
        )
        db.execute(
            """
            INSERT INTO workspace (
                id, workspace_root, cwd, client_context, created_at, updated_at, last_accessed_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "workspace-1",
                str(tmp_path),
                str(tmp_path),
                "{}",
                "2026-01-01T00:00:00+00:00",
                "2026-01-01T00:00:00+00:00",
                "2026-01-01T00:00:00+00:00",
            ),
        )
        db.execute(
            """
            INSERT INTO chat (
                id, user_id, workspace_id, title, status, is_pinned, metadata, extra,
                created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "chat-1",
                "user-1",
                "workspace-1",
                "SDK run",
                "active",
                0,
                '{"cairnly_runtime": {"sdk": true}}',
                "{}",
                "2026-01-01T00:00:00+00:00",
                "2026-01-01T00:01:00+00:00",
            ),
        )
        db.execute(
            """
            INSERT INTO chat_segment (
                chat_id, seq, path, first_line_kind, context_info, is_active, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                "chat-1",
                0,
                "segment-000.jsonl",
                "model_message",
                "{}",
                1,
                "2026-01-01T00:00:00+00:00",
            ),
        )
        db.commit()
    finally:
        db.close()

    segment = chat_dir / "segment-000.jsonl"
    segment.write_text(
        "\n".join(
            [
                json.dumps(
                    {
                        "kind": "model_message",
                        "id": "user-1",
                        "ts": "2026-01-01T00:00:01+00:00",
                        "payload": {
                            "kind": "request",
                            "parts": [
                                {"part_kind": "user-prompt", "content": "Hello"}
                            ],
                        },
                    }
                ),
                json.dumps(
                    {
                        "kind": "turn_meta",
                        "id": "meta-1",
                        "committed_msg_id": "assistant-1",
                        "ts": "2026-01-01T00:00:02+00:00",
                        "ui": {
                            "content": "Hi",
                            "usage": {"input_tokens": 1, "output_tokens": 1},
                        },
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    sessions = list_sessions(data_dir=data_dir)
    info = get_session_info("chat-1", data_dir=data_dir)
    messages = get_session_messages("chat-1", data_dir=data_dir)

    assert [session.session_id for session in sessions] == ["chat-1"]
    assert info is not None
    assert info.title == "SDK run"
    assert info.metadata["cairnly_runtime"]["sdk"] is True
    assert [message.role for message in messages] == ["user", "assistant"]
    assert [message.content for message in messages] == ["Hello", "Hi"]

    rename_session("chat-1", "Reviewed SDK run", data_dir=data_dir)
    tag_session("chat-1", "needs-followup", data_dir=data_dir)
    updated = get_session_info("chat-1", data_dir=data_dir)
    assert updated is not None
    assert updated.title == "Reviewed SDK run"
    assert updated.tag == "needs-followup"

    tag_session("chat-1", None, data_dir=data_dir)
    cleared = get_session_info("chat-1", data_dir=data_dir)
    assert cleared is not None
    assert cleared.tag is None
