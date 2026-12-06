"""Client-side SDK wrapper for a private Cairnly runtime worker."""

from __future__ import annotations

import asyncio
import inspect
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import AsyncIterable, AsyncIterator, Iterator
from pathlib import Path
from typing import Any

from cairnly_runtime.tools import SdkMcpServerConfig
from cairnly_runtime.types import (
    AssistantMessage,
    EventMessage,
    HookCallback,
    HookInput,
    HookMap,
    Message,
    PermissionCallback,
    PromptResult,
    ResultMessage,
    TextBlock,
    ToolPermissionDecision,
    ToolPermissionRequest,
    CairnlyAgentOptions,
    CairnlyApprovalError,
    CairnlyConfigurationError,
    CairnlyElicitationError,
    CairnlyMode,
    CairnlyPromptError,
    CairnlyProtocolError,
    CairnlyRuntimeError,
    CairnlyStructuredOutputError,
    CairnlyTimeoutError,
    CairnlyWorkerError,
    normalize_mode,
)

DEFAULT_PROMPT_TIMEOUT_SECONDS: float | None = None
DEFAULT_CLOSE_TIMEOUT_SECONDS = 10
_STREAM_DONE = object()


def cairnly(
    *,
    workspace: str | os.PathLike[str],
    mode: CairnlyMode = "edit",
    model: str | None = None,
    api_key: str | None = None,
    cwd: str | os.PathLike[str] | None = None,
    data_dir: str | os.PathLike[str] | None = None,
    mcp_config_path: str | os.PathLike[str] | None = None,
    extra_tool_server_ids: list[str] | None = None,
    disabled_mcp_server_ids: list[str] | None = None,
    instructions: str | None = None,
    gateway_url: str | None = None,
    registry_url: str | None = None,
    supabase_url: str | None = None,
    user_id: str | None = None,
    user_email: str | None = None,
    title: str | None = None,
    hooks: HookMap | None = None,
    permission_callback: PermissionCallback | None = None,
    sdk_mcp_servers: list[SdkMcpServerConfig] | None = None,
) -> CairnlyAgent:
    """Create a Cairnly agent bound to one workspace and one private worker."""

    return CairnlyAgent(
        workspace=workspace,
        mode=mode,
        model=model,
        api_key=api_key,
        cwd=cwd,
        data_dir=data_dir,
        mcp_config_path=mcp_config_path,
        extra_tool_server_ids=extra_tool_server_ids,
        disabled_mcp_server_ids=disabled_mcp_server_ids,
        instructions=instructions,
        gateway_url=gateway_url,
        registry_url=registry_url,
        supabase_url=supabase_url,
        user_id=user_id,
        user_email=user_email,
        title=title,
        hooks=hooks,
        permission_callback=permission_callback,
        sdk_mcp_servers=sdk_mcp_servers,
    )


async def query(
    *,
    prompt: str | AsyncIterable[str | dict[str, Any]],
    options: CairnlyAgentOptions | None = None,
    timeout: float | None = DEFAULT_PROMPT_TIMEOUT_SECONDS,
) -> AsyncIterator[Message]:
    """Run a one-shot prompt and yield typed SDK messages.

    This mirrors the Claude Agent SDK's high-level ``query`` shape while using
    Cairnly's local runtime worker under the hood. Assistant text and raw runtime
    events are yielded as the worker receives them.
    """

    opts = options or CairnlyAgentOptions()
    prompt_text = await _coerce_prompt(prompt)
    async with CairnlyAgent(**_agent_kwargs_from_options(opts)) as agent:
        async for message in agent.query(prompt_text, timeout=timeout):
            yield message


class CairnlyAgent:
    """Programmatic handle to a private Cairnly runtime instance."""

    def __init__(
        self,
        *,
        workspace: str | os.PathLike[str],
        mode: CairnlyMode = "edit",
        model: str | None = None,
        api_key: str | None = None,
        cwd: str | os.PathLike[str] | None = None,
        data_dir: str | os.PathLike[str] | None = None,
        mcp_config_path: str | os.PathLike[str] | None = None,
        extra_tool_server_ids: list[str] | None = None,
        disabled_mcp_server_ids: list[str] | None = None,
        instructions: str | None = None,
        gateway_url: str | None = None,
        registry_url: str | None = None,
        supabase_url: str | None = None,
        user_id: str | None = None,
        user_email: str | None = None,
        title: str | None = None,
        hooks: HookMap | None = None,
        permission_callback: PermissionCallback | None = None,
        sdk_mcp_servers: list[SdkMcpServerConfig] | None = None,
    ) -> None:
        self.workspace = Path(workspace).expanduser().resolve()
        if not self.workspace.exists():
            raise CairnlyConfigurationError(f"Workspace does not exist: {self.workspace}")
        if not self.workspace.is_dir():
            raise CairnlyConfigurationError(f"Workspace is not a directory: {self.workspace}")

        normalize_mode(mode)
        self.mode = mode
        self.model = model or os.getenv("CAIRNLY_LLM_ID")
        if not self.model:
            raise CairnlyConfigurationError("Cairnly model is required. Pass model= or set CAIRNLY_LLM_ID.")
        self.api_key = api_key or os.getenv("CAIRNLY_API_KEY")
        if not self.api_key:
            raise CairnlyConfigurationError("Cairnly API key is required. Pass api_key= or set CAIRNLY_API_KEY.")

        self.cwd = Path(cwd).expanduser().resolve() if cwd is not None else self.workspace
        self.mcp_config_path = (
            Path(mcp_config_path).expanduser().resolve()
            if mcp_config_path is not None
            else None
        )
        self.extra_tool_server_ids = list(extra_tool_server_ids or [])
        self.disabled_mcp_server_ids = list(disabled_mcp_server_ids or [])
        self.instructions = instructions
        self.gateway_url = gateway_url
        self.registry_url = registry_url
        self.supabase_url = supabase_url
        self.user_id = user_id
        self.user_email = user_email
        self.title = title
        self._hooks = _normalize_hooks(hooks)
        self.permission_callback = permission_callback
        self.sdk_mcp_servers = list(sdk_mcp_servers or [])

        if data_dir is None:
            self._data_dir = Path(tempfile.mkdtemp(prefix="cairnly-runtime-sdk-"))
            self._owns_data_dir = True
        else:
            self._data_dir = Path(data_dir).expanduser().resolve()
            self._owns_data_dir = False

        self._process: subprocess.Popen[str] | None = None
        self._responses: queue.Queue[dict[str, Any] | BaseException] = queue.Queue()
        self._request_lock = threading.RLock()
        self._reader_thread: threading.Thread | None = None
        self._initialized = False
        self._closed = False
        self._chat_id: str | None = None

    @property
    def chat_id(self) -> str | None:
        """Current chat id after lazy initialization."""

        return self._chat_id

    def prompt(
        self,
        prompt: str,
        *,
        timeout: float | None = DEFAULT_PROMPT_TIMEOUT_SECONDS,
    ) -> PromptResult:
        """Run one prompt and wait for completion."""

        self._ensure_initialized(timeout=timeout)
        self._emit_user_prompt_hook(prompt)
        response = self._request(
            {"command": "prompt", "prompt": prompt},
            timeout=timeout,
        )
        result = PromptResult.from_payload(response)
        self._chat_id = result.chat_id or self._chat_id
        self._emit_prompt_result_hooks(result)
        return result

    async def aprompt(
        self,
        prompt: str,
        *,
        timeout: float | None = DEFAULT_PROMPT_TIMEOUT_SECONDS,
    ) -> PromptResult:
        """Async wrapper around :meth:`prompt`."""

        return await asyncio.to_thread(self.prompt, prompt, timeout=timeout)

    def prompt_json(
        self,
        prompt: str,
        *,
        schema: dict[str, Any] | None = None,
        timeout: float | None = DEFAULT_PROMPT_TIMEOUT_SECONDS,
    ) -> Any:
        """Run a prompt that must return JSON and parse the result."""

        result = self.prompt(_json_prompt(prompt, schema=schema), timeout=timeout)
        return _parse_json_output(result.text)

    async def aprompt_json(
        self,
        prompt: str,
        *,
        schema: dict[str, Any] | None = None,
        timeout: float | None = DEFAULT_PROMPT_TIMEOUT_SECONDS,
    ) -> Any:
        """Async wrapper around :meth:`prompt_json`."""

        return await asyncio.to_thread(
            self.prompt_json,
            prompt,
            schema=schema,
            timeout=timeout,
        )

    async def query(
        self,
        prompt: str,
        *,
        timeout: float | None = DEFAULT_PROMPT_TIMEOUT_SECONDS,
    ) -> AsyncIterator[Message]:
        """Run a prompt and yield assistant/result messages."""

        iterator = self.stream_prompt(prompt, timeout=timeout)
        while True:
            message = await asyncio.to_thread(_next_stream_item, iterator)
            if message is _STREAM_DONE:
                break
            yield message

    def stream_prompt(
        self,
        prompt: str,
        *,
        timeout: float | None = DEFAULT_PROMPT_TIMEOUT_SECONDS,
    ) -> Iterator[Message]:
        """Run one prompt and synchronously yield live typed messages."""

        self._ensure_initialized(timeout=timeout)
        self._emit_user_prompt_hook(prompt)
        start = time.perf_counter()
        result: PromptResult | None = None
        for frame in self._stream_request(
            {"command": "prompt_stream", "prompt": prompt},
            timeout=timeout,
        ):
            if "event" in frame:
                event = frame["event"]
                if not isinstance(event, dict):
                    raise CairnlyProtocolError("Worker stream event was not an object.")
                self._emit_runtime_event_hooks(event)
                yield from _messages_from_event(event, chat_id=self._chat_id or "")
                continue
            data = frame.get("data")
            if not isinstance(data, dict):
                raise CairnlyProtocolError("Worker final stream response did not include data.")
            result = PromptResult.from_payload(data)
            self._chat_id = result.chat_id or self._chat_id

        if result is None:
            raise CairnlyProtocolError("Worker stream ended without a final result.")
        duration_ms = max(0, round((time.perf_counter() - start) * 1000))
        self._emit_stop_hook(result)
        yield ResultMessage(
            duration_ms=duration_ms,
            chat_id=result.chat_id,
            result=result.text,
            usage=result.usage,
            prompt_result=result,
        )

    def set_mode(self, mode: CairnlyMode, *, timeout: float | None = DEFAULT_PROMPT_TIMEOUT_SECONDS) -> None:
        """Change the chat's public SDK mode for subsequent prompts."""

        normalize_mode(mode)
        self.mode = mode
        if not self._initialized:
            return
        response = self._request(
            {"command": "set_mode", "mode": mode},
            timeout=timeout,
        )
        chat_id = response.get("chat_id")
        if isinstance(chat_id, str):
            self._chat_id = chat_id

    def set_model(
        self,
        model: str | None = None,
        *,
        timeout: float | None = DEFAULT_PROMPT_TIMEOUT_SECONDS,
    ) -> None:
        """Change the model for subsequent prompts."""

        resolved_model = model or os.getenv("CAIRNLY_LLM_ID")
        if not resolved_model:
            raise CairnlyConfigurationError("Cairnly model is required. Pass model= or set CAIRNLY_LLM_ID.")
        self.model = resolved_model
        if not self._initialized:
            return
        response = self._request(
            {"command": "set_model", "model": resolved_model},
            timeout=timeout,
        )
        chat_id = response.get("chat_id")
        if isinstance(chat_id, str):
            self._chat_id = chat_id

    def toggle_mcp_server(
        self,
        server_id: str,
        *,
        enabled: bool,
        timeout: float | None = DEFAULT_PROMPT_TIMEOUT_SECONDS,
    ) -> list[str]:
        """Enable or disable one configured MCP server for subsequent prompts."""

        if not server_id.strip():
            raise CairnlyConfigurationError("MCP server id must not be empty.")
        if enabled:
            self.disabled_mcp_server_ids = [
                item for item in self.disabled_mcp_server_ids if item != server_id
            ]
        elif server_id not in self.disabled_mcp_server_ids:
            self.disabled_mcp_server_ids.append(server_id)
            self.disabled_mcp_server_ids.sort()
        if not self._initialized:
            return list(self.disabled_mcp_server_ids)
        response = self._request(
            {
                "command": "toggle_mcp_server",
                "server_id": server_id,
                "enabled": enabled,
            },
            timeout=timeout,
        )
        disabled = response.get("disabled_mcp_server_ids")
        if not isinstance(disabled, list) or any(
            not isinstance(item, str) for item in disabled
        ):
            raise CairnlyProtocolError(
                "Worker toggle_mcp_server response did not include disabled server ids."
            )
        self.disabled_mcp_server_ids = list(disabled)
        chat_id = response.get("chat_id")
        if isinstance(chat_id, str):
            self._chat_id = chat_id
        return list(self.disabled_mcp_server_ids)

    def get_server_info(
        self,
        *,
        timeout: float | None = DEFAULT_PROMPT_TIMEOUT_SECONDS,
    ) -> dict[str, Any]:
        """Return basic worker/session state for this agent."""

        self._ensure_initialized(timeout=timeout)
        return self._request({"command": "server_info"}, timeout=timeout)

    def reset_session(
        self,
        *,
        timeout: float | None = DEFAULT_PROMPT_TIMEOUT_SECONDS,
    ) -> str:
        """Create a fresh chat in the same worker and return the new chat id."""

        self._ensure_initialized(timeout=timeout)
        response = self._request({"command": "reset_session"}, timeout=timeout)
        chat_id = response.get("chat_id")
        if not isinstance(chat_id, str) or not chat_id:
            raise CairnlyProtocolError("Worker reset_session response did not include chat_id.")
        self._chat_id = chat_id
        return chat_id

    def close(self, *, force: bool = False) -> None:
        """Shut down the private worker and clean SDK-owned temp data."""

        if self._closed:
            return
        self._closed = True
        process = self._process
        if force:
            self._abort_pending_requests()
            if process is not None:
                self._terminate_process(process)
            self._process = None
            if self._owns_data_dir:
                shutil.rmtree(self._data_dir, ignore_errors=True)
            return

        if process is not None and process.poll() is None:
            try:
                self._request({"command": "close"}, timeout=DEFAULT_CLOSE_TIMEOUT_SECONDS)
            except CairnlyRuntimeError:
                pass
            self._terminate_process(process)
        self._process = None
        if self._owns_data_dir:
            shutil.rmtree(self._data_dir, ignore_errors=True)

    async def aclose(self, *, force: bool = False) -> None:
        """Async wrapper around :meth:`close`."""

        await asyncio.to_thread(self.close, force=force)

    def __enter__(self) -> CairnlyAgent:
        return self

    def __exit__(self, _exc_type: object, _exc: object, _tb: object) -> None:
        self.close()

    async def __aenter__(self) -> CairnlyAgent:
        return self

    async def __aexit__(self, _exc_type: object, _exc: object, _tb: object) -> None:
        await self.aclose()

    def _ensure_initialized(self, *, timeout: float | None) -> None:
        if self._closed:
            raise CairnlyWorkerError("CairnlyAgent is closed.")
        if self._initialized:
            return
        self._start_worker()
        mcp_config_path = self._prepare_mcp_config()
        response = self._request(
            {
                "command": "initialize",
                "workspace": str(self.workspace),
                "mode": self.mode,
                "model": self.model,
                "api_key": self.api_key,
                "cwd": str(self.cwd),
                "data_dir": str(self._data_dir),
                "mcp_config_path": str(mcp_config_path)
                if mcp_config_path is not None
                else None,
                "extra_tool_server_ids": self.extra_tool_server_ids,
                "disabled_mcp_server_ids": self.disabled_mcp_server_ids,
                "instructions": self.instructions,
                "gateway_url": self.gateway_url,
                "registry_url": self.registry_url,
                "supabase_url": self.supabase_url,
                "user_id": self.user_id,
                "user_email": self.user_email,
                "title": self.title,
                "interactive_approvals": self.permission_callback is not None,
            },
            timeout=timeout,
        )
        chat_id = response.get("chat_id")
        if not isinstance(chat_id, str) or not chat_id:
            raise CairnlyProtocolError("Worker initialize response did not include chat_id.")
        self._chat_id = chat_id
        self._initialized = True
        self._emit_hook(
            "SessionStart",
            HookInput(hook_event="SessionStart", chat_id=self._chat_id),
        )

    def _start_worker(self) -> None:
        if self._process is not None:
            return
        self._data_dir.mkdir(parents=True, exist_ok=True)
        env = os.environ.copy()
        env["PYTHONUNBUFFERED"] = "1"
        env["CAIRNLY_DATA_DIR"] = str(self._data_dir)
        cmd = [sys.executable, "-m", "cairnly_runtime._worker"]
        try:
            self._process = subprocess.Popen(
                cmd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=None,
                text=True,
                bufsize=1,
                cwd=str(self.workspace),
                env=env,
            )
        except OSError as exc:
            raise CairnlyWorkerError(f"Failed to start Cairnly worker: {exc}") from exc
        self._reader_thread = threading.Thread(
            target=self._read_worker_stdout,
            name="cairnly-runtime-worker-reader",
            daemon=True,
        )
        self._reader_thread.start()

    def _read_worker_stdout(self) -> None:
        process = self._process
        if process is None or process.stdout is None:
            return
        try:
            for line in process.stdout:
                try:
                    payload = json.loads(line)
                except json.JSONDecodeError as exc:
                    self._responses.put(CairnlyProtocolError(f"Malformed worker JSON: {exc}"))
                    continue
                if isinstance(payload, dict):
                    self._responses.put(payload)
                else:
                    self._responses.put(CairnlyProtocolError("Worker response was not an object."))
            returncode = process.poll()
            suffix = (
                f" with code {returncode}"
                if returncode is not None
                else ""
            )
            self._responses.put(CairnlyWorkerError(f"Cairnly worker stdout closed{suffix}."))
        except Exception as exc:  # pragma: no cover - defensive reader path
            self._responses.put(CairnlyWorkerError(f"Worker stdout reader failed: {exc}"))

    def _abort_pending_requests(self) -> None:
        self._responses.put(CairnlyWorkerError("Cairnly worker was force-closed."))

    def _request(
        self,
        payload: dict[str, Any],
        *,
        timeout: float | None,
    ) -> dict[str, Any]:
        process = self._process
        if process is None or process.stdin is None:
            raise CairnlyWorkerError("Cairnly worker is not running.")
        if process.poll() is not None:
            raise CairnlyWorkerError(f"Cairnly worker exited with code {process.returncode}.")

        with self._request_lock:
            try:
                process.stdin.write(json.dumps(payload) + "\n")
                process.stdin.flush()
            except OSError as exc:
                raise CairnlyWorkerError(f"Failed to write to Cairnly worker: {exc}") from exc

            while True:
                try:
                    response = self._responses.get(timeout=timeout)
                except queue.Empty as exc:
                    self._terminate_process(process)
                    raise CairnlyTimeoutError(
                        "Timed out waiting for Cairnly worker response."
                    ) from exc

                if isinstance(response, BaseException):
                    raise response
                if not isinstance(response, dict):
                    raise CairnlyProtocolError("Worker response was not an object.")
                if response.get("ok") is not True:
                    raise _exception_from_error(response.get("error"))
                if "approval_request" in response:
                    self._answer_approval_request(
                        response["approval_request"],
                        process,
                    )
                    continue
                data = response.get("data")
                if not isinstance(data, dict):
                    raise CairnlyProtocolError(
                        "Worker response did not include an object data payload."
                    )
                return data

    def _stream_request(
        self,
        payload: dict[str, Any],
        *,
        timeout: float | None,
    ) -> Iterator[dict[str, Any]]:
        process = self._process
        if process is None or process.stdin is None:
            raise CairnlyWorkerError("Cairnly worker is not running.")
        if process.poll() is not None:
            raise CairnlyWorkerError(f"Cairnly worker exited with code {process.returncode}.")

        with self._request_lock:
            try:
                process.stdin.write(json.dumps(payload) + "\n")
                process.stdin.flush()
            except OSError as exc:
                raise CairnlyWorkerError(f"Failed to write to Cairnly worker: {exc}") from exc

            while True:
                try:
                    response = self._responses.get(timeout=timeout)
                except queue.Empty as exc:
                    self._terminate_process(process)
                    raise CairnlyTimeoutError("Timed out waiting for Cairnly worker response.") from exc

                if isinstance(response, BaseException):
                    raise response
                if not isinstance(response, dict):
                    raise CairnlyProtocolError("Worker response was not an object.")
                if response.get("ok") is not True:
                    raise _exception_from_error(response.get("error"))
                if "approval_request" in response:
                    self._answer_approval_request(response["approval_request"], process)
                    continue
                if "event" in response:
                    yield response
                    continue
                data = response.get("data")
                if not isinstance(data, dict):
                    raise CairnlyProtocolError(
                        "Worker response did not include an object data payload."
                    )
                yield response
                return

    def _prepare_mcp_config(self) -> Path | None:
        if not self.sdk_mcp_servers:
            return self.mcp_config_path

        mcp_root = self._data_dir / "sdk-mcp"
        manifests_dir = mcp_root / "manifests"
        manifests_dir.mkdir(parents=True, exist_ok=True)
        raw = self._read_base_mcp_config()
        raw_servers = raw.get("mcpServers")
        if raw_servers is None:
            raw_servers = {}
        if not isinstance(raw_servers, dict):
            raise CairnlyConfigurationError("Base MCP config 'mcpServers' must be an object.")
        servers = dict(raw_servers)
        for server in self.sdk_mcp_servers:
            alias = server.server_alias
            manifest_path = manifests_dir / f"{alias}.json"
            manifest_path.write_text(
                json.dumps(server.manifest(), indent=2, sort_keys=True),
                encoding="utf-8",
            )
            servers[alias] = {
                "command": sys.executable,
                "args": [
                    "-m",
                    "cairnly_runtime.sdk_mcp_server",
                    str(manifest_path),
                ],
                "env": self._sdk_mcp_env(server),
                "required": server.required,
            }
        raw["mcpServers"] = servers
        config_path = mcp_root / "mcp.json"
        config_path.write_text(
            json.dumps(raw, indent=2, sort_keys=True),
            encoding="utf-8",
        )
        return config_path

    def _read_base_mcp_config(self) -> dict[str, Any]:
        if self.mcp_config_path is None:
            return {}
        if not self.mcp_config_path.exists():
            return {}
        try:
            raw = json.loads(self.mcp_config_path.read_text(encoding="utf-8"))
        except Exception as exc:
            raise CairnlyConfigurationError(
                f"Unable to read base MCP config {self.mcp_config_path}: {exc}"
            ) from exc
        if not isinstance(raw, dict):
            raise CairnlyConfigurationError("Base MCP config must be a JSON object.")
        return dict(raw)

    def _sdk_mcp_env(self, server: SdkMcpServerConfig) -> dict[str, str]:
        env = dict(server.env)
        if "PYTHONPATH" not in env:
            pythonpath = _join_pythonpath(
                str(self.cwd),
                str(self.workspace),
                os.getenv("PYTHONPATH"),
            )
            if pythonpath:
                env["PYTHONPATH"] = pythonpath
        return env

    def _emit_user_prompt_hook(self, prompt: str) -> None:
        self._emit_hook(
            "UserPromptSubmit",
            HookInput(
                hook_event="UserPromptSubmit",
                chat_id=self._chat_id,
                prompt=prompt,
            ),
        )

    def _answer_approval_request(
        self,
        raw_event: object,
        process: subprocess.Popen[str],
    ) -> None:
        if self.permission_callback is None:
            raise CairnlyApprovalError(
                "Runtime requested tool approval but no permission_callback was configured."
            )
        if process.stdin is None:
            raise CairnlyWorkerError("Cairnly worker stdin is closed.")
        if not isinstance(raw_event, dict):
            raise CairnlyProtocolError("Worker approval_request was not an object.")
        request_id = raw_event.get("request_id")
        if not isinstance(request_id, str) or not request_id:
            raise CairnlyProtocolError("Worker approval_request is missing request_id.")
        raw_tool_calls = raw_event.get("tool_calls")
        if not isinstance(raw_tool_calls, list):
            raise CairnlyProtocolError("Worker approval_request tool_calls must be a list.")

        try:
            decisions = self._permission_decisions(request_id, raw_tool_calls, raw_event)
            payload = {
                "command": "approval_response",
                "request_id": request_id,
                "decisions": decisions,
            }
            process.stdin.write(json.dumps(payload) + "\n")
            process.stdin.flush()
        except Exception:
            self._terminate_process(process)
            raise

    def _permission_decisions(
        self,
        request_id: str,
        raw_tool_calls: list[Any],
        raw_event: dict[str, Any],
    ) -> dict[str, dict[str, Any]]:
        decisions: dict[str, dict[str, Any]] = {}
        for raw_call in raw_tool_calls:
            if not isinstance(raw_call, dict):
                raise CairnlyProtocolError("Worker approval_request tool call was not an object.")
            tool_call_id = raw_call.get("tool_call_id")
            if not isinstance(tool_call_id, str) or not tool_call_id:
                raise CairnlyProtocolError(
                    "Worker approval_request tool call is missing tool_call_id."
                )
            request = ToolPermissionRequest(
                request_id=request_id,
                tool_call_id=tool_call_id,
                tool_name=raw_call.get("tool_name")
                if isinstance(raw_call.get("tool_name"), str)
                else None,
                args=raw_call.get("args"),
                reason=raw_call.get("reason")
                if isinstance(raw_call.get("reason"), str)
                else None,
                raw_call=dict(raw_call),
                raw_event=raw_event,
            )
            assert self.permission_callback is not None
            result = self.permission_callback(request)
            if inspect.isawaitable(result):
                close = getattr(result, "close", None)
                if callable(close):
                    close()
                raise CairnlyConfigurationError(
                    "Cairnly SDK permission_callback must be a synchronous callable."
                )
            decision = _normalize_permission_decision(result)
            decisions[tool_call_id] = {
                "approved": decision.approved,
                "persist": decision.persist,
                **({"message": decision.message} if decision.message else {}),
            }
        return decisions

    def _emit_prompt_result_hooks(self, result: PromptResult) -> None:
        for event in result.events:
            self._emit_runtime_event_hooks(event)
        self._emit_stop_hook(result)

    def _emit_runtime_event_hooks(self, event: dict[str, Any]) -> None:
        event_type = str(event.get("type") or "event")
        tool_name = _event_tool_name(event)
        tool_call_id = _event_tool_call_id(event)
        base = HookInput(
            hook_event="Event",
            chat_id=self._chat_id,
            runtime_event=event,
            event_type=event_type,
            tool_name=tool_name,
            tool_call_id=tool_call_id,
        )
        self._emit_hook("Event", base)
        self._emit_hook(
            event_type,
            HookInput(
                hook_event=event_type,
                chat_id=self._chat_id,
                runtime_event=event,
                event_type=event_type,
                tool_name=tool_name,
                tool_call_id=tool_call_id,
            ),
        )
        if event_type == "tool_call":
            self._emit_hook(
                "PreToolUse",
                HookInput(
                    hook_event="PreToolUse",
                    chat_id=self._chat_id,
                    runtime_event=event,
                    event_type=event_type,
                    tool_name=tool_name,
                    tool_call_id=tool_call_id,
                ),
            )
        elif event_type == "tool_result":
            self._emit_hook(
                "PostToolUse",
                HookInput(
                    hook_event="PostToolUse",
                    chat_id=self._chat_id,
                    runtime_event=event,
                    event_type=event_type,
                    tool_name=tool_name,
                    tool_call_id=tool_call_id,
                ),
            )

    def _emit_stop_hook(self, result: PromptResult) -> None:
        self._emit_hook(
            "Stop",
            HookInput(
                hook_event="Stop",
                chat_id=result.chat_id or self._chat_id,
                result=result,
            ),
        )

    def _emit_hook(self, hook_event: str, payload: HookInput) -> None:
        callbacks = [*self._hooks.get(hook_event, ()), *self._hooks.get("*", ())]
        for callback in callbacks:
            result = callback(payload)
            if inspect.isawaitable(result):
                close = getattr(result, "close", None)
                if callable(close):
                    close()
                raise CairnlyConfigurationError(
                    "Cairnly SDK hooks must be synchronous callables."
                )

    @staticmethod
    def _terminate_process(process: subprocess.Popen[str]) -> None:
        if process.poll() is not None:
            return
        try:
            process.terminate()
            process.wait(timeout=3)
        except Exception:
            try:
                process.kill()
            except Exception:
                pass


def _exception_from_error(raw: object) -> CairnlyRuntimeError:
    if not isinstance(raw, dict):
        return CairnlyWorkerError("Cairnly worker returned an unknown error.")
    code = str(raw.get("code") or "worker_error")
    message = str(raw.get("message") or "Cairnly worker failed.")
    if code == "approval_required":
        return CairnlyApprovalError(message)
    if code == "elicitation_required":
        return CairnlyElicitationError(message)
    if code == "prompt_error":
        return CairnlyPromptError(message)
    if code == "configuration_error":
        return CairnlyConfigurationError(message)
    if code == "protocol_error":
        return CairnlyProtocolError(message)
    return CairnlyWorkerError(message)


def _agent_kwargs_from_options(options: CairnlyAgentOptions) -> dict[str, Any]:
    return {
        "workspace": options.workspace,
        "mode": options.mode,
        "model": options.model,
        "api_key": options.api_key,
        "cwd": options.cwd,
        "data_dir": options.data_dir,
        "mcp_config_path": options.mcp_config_path,
        "extra_tool_server_ids": options.extra_tool_server_ids,
        "disabled_mcp_server_ids": options.disabled_mcp_server_ids,
        "instructions": options.instructions,
        "gateway_url": options.gateway_url,
        "registry_url": options.registry_url,
        "supabase_url": options.supabase_url,
        "user_id": options.user_id,
        "user_email": options.user_email,
        "title": options.title,
        "hooks": options.hooks,
        "permission_callback": options.permission_callback,
        "sdk_mcp_servers": options.sdk_mcp_servers,
    }


async def _coerce_prompt(prompt: str | AsyncIterable[str | dict[str, Any]]) -> str:
    if isinstance(prompt, str):
        return prompt

    parts: list[str] = []
    async for item in prompt:
        if isinstance(item, str):
            parts.append(item)
            continue
        if isinstance(item, dict):
            content = item.get("content") or item.get("text")
            if isinstance(content, str):
                parts.append(content)
                continue
        raise CairnlyConfigurationError(
            "query prompt streams must yield strings or objects with string content/text."
        )
    return "".join(parts)


def _next_stream_item(iterator: Iterator[Any]) -> Any:
    try:
        return next(iterator)
    except StopIteration:
        return _STREAM_DONE


def _normalize_hooks(hooks: HookMap | None) -> dict[str, list[HookCallback]]:
    normalized: dict[str, list[HookCallback]] = {}
    if not hooks:
        return normalized
    for event, callbacks in hooks.items():
        if callable(callbacks):
            normalized[event] = [callbacks]
            continue
        if not isinstance(callbacks, list) or any(not callable(cb) for cb in callbacks):
            raise CairnlyConfigurationError(
                f"Hook {event!r} must be a callable or list of callables."
            )
        normalized[event] = list(callbacks)
    return normalized


def _normalize_permission_decision(raw: object) -> ToolPermissionDecision:
    if isinstance(raw, ToolPermissionDecision):
        return raw
    if isinstance(raw, bool):
        return ToolPermissionDecision(approved=raw)
    if raw is None:
        return ToolPermissionDecision(
            approved=False,
            message="Permission callback returned no decision.",
        )
    if isinstance(raw, dict):
        approved = raw.get("approved")
        if not isinstance(approved, bool):
            raise CairnlyConfigurationError(
                "permission_callback dict decisions must include boolean 'approved'."
            )
        message = raw.get("message")
        persist = raw.get("persist", False)
        if message is not None and not isinstance(message, str):
            raise CairnlyConfigurationError(
                "permission_callback decision 'message' must be a string when provided."
            )
        if not isinstance(persist, bool):
            raise CairnlyConfigurationError(
                "permission_callback decision 'persist' must be a boolean when provided."
            )
        return ToolPermissionDecision(
            approved=approved,
            message=message,
            persist=persist,
        )
    raise CairnlyConfigurationError(
        "permission_callback must return ToolPermissionDecision, bool, dict, or None."
    )


def _event_tool_name(event: dict[str, Any]) -> str | None:
    for key in ("name", "tool_name"):
        value = event.get(key)
        if isinstance(value, str) and value:
            return value
    return None


def _event_tool_call_id(event: dict[str, Any]) -> str | None:
    for key in ("call_id", "tool_call_id", "id"):
        value = event.get(key)
        if isinstance(value, str) and value:
            return value
    return None


def _join_pythonpath(*parts: str | None) -> str:
    seen: set[str] = set()
    items: list[str] = []
    separator = os.pathsep
    for part in parts:
        if not part:
            continue
        for item in str(part).split(separator):
            if item and item not in seen:
                seen.add(item)
                items.append(item)
    return separator.join(items)


def _json_prompt(prompt: str, *, schema: dict[str, Any] | None) -> str:
    instruction = (
        "Return only valid JSON. Do not wrap the JSON in Markdown. "
        "Do not include prose before or after the JSON."
    )
    if schema is None:
        return f"{prompt.rstrip()}\n\n{instruction}"
    return (
        f"{prompt.rstrip()}\n\n{instruction}\n\n"
        f"JSON Schema:\n{json.dumps(schema, sort_keys=True)}"
    )


def _parse_json_output(text: str) -> Any:
    raw = text.strip()
    if raw.startswith("```"):
        lines = raw.splitlines()
        if len(lines) >= 2 and lines[-1].strip() == "```":
            raw = "\n".join(lines[1:-1]).strip()
            if raw.lower().startswith("json\n"):
                raw = raw[5:].strip()
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise CairnlyStructuredOutputError(
            f"Model response was not valid JSON: {exc.msg}."
        ) from exc


def _messages_from_event(event: dict[str, Any], *, chat_id: str) -> list[Message]:
    if event.get("type") == "text_delta" and isinstance(event.get("text"), str):
        return [
            AssistantMessage(
                content=[TextBlock(text=str(event["text"]))],
                chat_id=chat_id,
                raw_event=event,
            )
        ]
    event_type = str(event.get("type") or "event")
    return [EventMessage(event=event, chat_id=chat_id, event_type=event_type)]


def _messages_from_result(result: PromptResult, *, duration_ms: int) -> list[Message]:
    messages: list[Message] = []
    text_events = [
        event
        for event in result.events
        if event.get("type") == "text_delta" and isinstance(event.get("text"), str)
    ]
    for event in text_events:
        messages.extend(_messages_from_event(event, chat_id=result.chat_id))
    if not text_events and result.text:
        messages.append(
            AssistantMessage(
                content=[TextBlock(text=result.text)],
                chat_id=result.chat_id,
            )
        )
    messages.append(
        ResultMessage(
            duration_ms=duration_ms,
            chat_id=result.chat_id,
            result=result.text,
            usage=result.usage,
            prompt_result=result,
        )
    )
    return messages
