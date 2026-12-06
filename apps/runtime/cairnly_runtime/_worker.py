"""Private stdio JSONL worker for :mod:`cairnly_runtime`.

This module is intentionally not a public CLI. The SDK starts it as
``python -m cairnly_runtime._worker`` and talks to it over stdin/stdout.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import traceback
from pathlib import Path
from typing import TYPE_CHECKING, Any

from local_runtime.chat.sessions import SessionManager
from local_runtime.harness.tools.approval import resolve_approval
from local_runtime.persistence.sql.engine import init_db, open_db
from local_runtime.schemas.common import ClientContext, ComposerPreferences
from local_runtime.settings import RuntimeSettings
from cairnly_sdk.client.ws_protocol import ApprovalResponseMessage
from cairnly_sdk.discovery.locator import ServiceLocator, set_default_locator

from cairnly_runtime.types import CairnlyConfigurationError, normalize_mode

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

_PROTOCOL_STDOUT = sys.stdout
sys.stdout = sys.stderr

DEFAULT_SDK_INSTRUCTIONS = """SDK autonomous run.

You are running inside a non-interactive Cairnly SDK session.
- Do not ask the user questions.
- Do not request interactive approvals or elicitation.
- Complete the requested task autonomously using the workspace context.
- Ignore persistent memory unless it is directly relevant to the caller's task.
- If a blocker prevents completion, explain it as an error in the requested output or final response.
"""


class WorkerState:
    """Owns one minimal local-runtime prompt stack."""

    def __init__(self) -> None:
        self.settings: RuntimeSettings | None = None
        self.engine: Any | None = None
        self.db_conn: Any | None = None
        self.session_factory: Any | None = None
        self.manager: SessionManager | None = None
        self.workspace_id: str | None = None
        self.chat_id: str | None = None
        self.user_id: str | None = None
        self.user_email: str | None = None
        self.mode: str | None = None
        self.model: str | None = None
        self.interactive_approvals = False
        self.extra_tool_server_ids: list[str] = []
        self.disabled_mcp_server_ids: list[str] = []
        self.title: str | None = None
        self.instructions: str | None = None

    async def initialize(self, request: dict[str, Any]) -> dict[str, Any]:
        if self.manager is not None:
            return {"chat_id": self.chat_id}

        workspace = _required_path(request, "workspace")
        if not workspace.is_dir():
            raise CairnlyConfigurationError(f"Workspace is not a directory: {workspace}")
        data_dir = _required_path(request, "data_dir")
        data_dir.mkdir(parents=True, exist_ok=True)

        public_mode = _required_str(request, "mode")
        runtime_mode = normalize_mode(public_mode)
        model = _required_str(request, "model")
        api_key = _required_str(request, "api_key")
        self.interactive_approvals = bool(request.get("interactive_approvals"))
        cwd = Path(str(request.get("cwd") or workspace)).expanduser().resolve()
        mcp_config_path = (
            Path(str(request["mcp_config_path"])).expanduser().resolve()
            if request.get("mcp_config_path")
            else None
        )

        settings_kwargs: dict[str, Any] = {
            "default_cwd": cwd,
            "db_path": data_dir / "cairnly.db",
            "lock_path": data_dir / "runtime.lock",
            "auth_path": data_dir / "auth.json",
            "non_interactive": not self.interactive_approvals,
        }
        if request.get("gateway_url"):
            settings_kwargs["api_gateway_url"] = request["gateway_url"]
        if request.get("registry_url"):
            settings_kwargs["registry_url"] = request["registry_url"]
        if request.get("supabase_url"):
            settings_kwargs["supabase_url"] = request["supabase_url"]

        self.settings = RuntimeSettings(**settings_kwargs)
        if self.settings.registry_url:
            set_default_locator(ServiceLocator(self.settings.registry_url))

        self.engine, self.session_factory = await init_db(
            self.settings.db_path,
            dev_mode=self.settings.dev_mode,
        )
        self.db_conn = await open_db(self.settings.db_path)
        self.manager = SessionManager(
            self.settings,
            self.db_conn,
            session_factory=self.session_factory,
        )

        self.user_id = _optional_str(request, "user_id")
        self.user_email = _optional_str(request, "user_email")
        self.mode = public_mode
        self.model = model
        self.extra_tool_server_ids = _optional_str_list(request, "extra_tool_server_ids")
        self.disabled_mcp_server_ids = _optional_str_list(
            request, "disabled_mcp_server_ids"
        )
        self.title = _optional_str(request, "title")
        self.instructions = _sdk_instructions(_optional_str(request, "instructions"))

        auth_payload: dict[str, Any] = {"access_token": api_key}
        if self.user_id or self.user_email:
            auth_payload["user"] = {
                **({"id": self.user_id} if self.user_id else {}),
                **({"email": self.user_email} if self.user_email else {}),
            }
        await self.manager.auth.save_auth_payload(auth_payload)

        row = await self.manager.workspace_store.upsert(
            str(workspace),
            cwd=str(cwd),
            client_context={
                "host_client": "other",
                "client_name": "cairnly-runtime-sdk",
                "platform": sys.platform,
                "shell": os.environ.get("SHELL"),
            },
            mcp_config_path=str(mcp_config_path) if mcp_config_path else None,
        )
        self.workspace_id = row.id
        chat_id = await self._create_chat(runtime_mode=runtime_mode)
        return {"chat_id": chat_id}

    async def prompt(self, request: dict[str, Any]) -> dict[str, Any]:
        events: list[dict[str, Any]] = []
        async for event in self._run_prompt_events(request):
            events.append(event)
        return self._prompt_result(events)

    async def prompt_stream(self, request: dict[str, Any]) -> dict[str, Any]:
        events: list[dict[str, Any]] = []
        async for event in self._run_prompt_events(request):
            events.append(event)
            _write_response({"ok": True, "event": event})
        return self._prompt_result(events)

    async def set_mode(self, request: dict[str, Any]) -> dict[str, Any]:
        self._require_initialized()
        public_mode = _required_str(request, "mode")
        runtime_mode = normalize_mode(public_mode)
        self.mode = public_mode
        await self._update_chat_preferences(runtime_mode=runtime_mode)
        return {"chat_id": self.chat_id}

    async def set_model(self, request: dict[str, Any]) -> dict[str, Any]:
        self._require_initialized()
        self.model = _required_str(request, "model")
        await self._update_chat_preferences(runtime_mode=normalize_mode(self.mode or "edit"))
        return {"chat_id": self.chat_id, "model": self.model}

    async def toggle_mcp_server(self, request: dict[str, Any]) -> dict[str, Any]:
        self._require_initialized()
        server_id = _required_str(request, "server_id")
        enabled = request.get("enabled")
        if not isinstance(enabled, bool):
            raise CairnlyConfigurationError("Worker request field 'enabled' must be a boolean.")
        disabled = set(self.disabled_mcp_server_ids)
        if enabled:
            disabled.discard(server_id)
        else:
            disabled.add(server_id)
        self.disabled_mcp_server_ids = sorted(disabled)
        await self._update_chat_preferences(runtime_mode=normalize_mode(self.mode or "edit"))
        return {
            "chat_id": self.chat_id,
            "disabled_mcp_server_ids": self.disabled_mcp_server_ids,
        }

    async def server_info(self) -> dict[str, Any]:
        self._require_initialized()
        return {
            "chat_id": self.chat_id,
            "workspace_id": self.workspace_id,
            "mode": self.mode,
            "model": self.model,
            "extra_tool_server_ids": self.extra_tool_server_ids,
            "disabled_mcp_server_ids": self.disabled_mcp_server_ids,
            "interactive_approvals": self.interactive_approvals,
        }

    async def reset_session(self) -> dict[str, Any]:
        self._require_initialized()
        assert self.manager is not None
        assert self.chat_id is not None
        await self.manager.chat_agents.close(self.chat_id)
        runtime_mode = normalize_mode(self.mode or "edit")
        chat_id = await self._create_chat(runtime_mode=runtime_mode)
        return {"chat_id": chat_id}

    async def close(self) -> dict[str, Any]:
        if self.manager is not None:
            await self.manager.chat_agents.close_all()
            await self.manager.workspace_registry.close_all()
        if self.db_conn is not None:
            await self.db_conn.close()
        if self.engine is not None:
            await self.engine.dispose()
        return {"closed": True}

    async def _run_prompt_events(self, request: dict[str, Any]) -> AsyncIterator[dict[str, Any]]:
        self._require_initialized()
        prompt = _required_str(request, "prompt")
        assert self.manager is not None
        assert self.chat_id is not None

        async for event in self.manager.run_prompt(self.chat_id, prompt=prompt):
            if event.get("type") == "approval_request":
                if not self.interactive_approvals:
                    raise RuntimeError(
                        "approval_required: Cairnly SDK sessions are non-interactive."
                    )
                await self._resolve_approval_request(event)
                yield event
                continue
            if event.get("type") == "elicitation_request":
                raise RuntimeError(
                    "elicitation_required: Cairnly SDK sessions are non-interactive."
                )
            if event.get("type") == "error":
                raise RuntimeError(str(event.get("error") or "Prompt failed."))
            yield event

    def _prompt_result(self, events: list[dict[str, Any]]) -> dict[str, Any]:
        text, committed_message_id, user_message_id = _extract_text_and_ids(events)
        usage = next(
            (
                event
                for event in reversed(events)
                if event.get("type") == "usage"
            ),
            None,
        )
        return {
            "chat_id": self.chat_id,
            "text": text,
            "events": events,
            "usage": usage,
            "committed_message_id": committed_message_id,
            "user_message_id": user_message_id,
        }

    async def _create_chat(self, *, runtime_mode: str) -> str:
        assert self.manager is not None
        assert self.workspace_id is not None
        chat = await self.manager.chat_repository.create_chat(
            workspace_id=self.workspace_id,
            title=self.title,
            composer_preferences=self._composer_preferences(runtime_mode),
            client_context=ClientContext(
                host_client="other",
                client_name="cairnly-runtime-sdk",
                platform=sys.platform,
                shell=os.environ.get("SHELL"),
            ),
            user_id=self.user_id,
            user_email=self.user_email,
        )
        await self.manager.store.update_chat(
            chat.chat_id,
            chat.user_id,
            metadata_updates={
                "cairnly_runtime": {
                    "sdk": True,
                    "instructions": self.instructions,
                    "mode": self.mode,
                }
            },
        )
        self.chat_id = chat.chat_id
        return chat.chat_id

    def _composer_preferences(self, runtime_mode: str) -> ComposerPreferences:
        return ComposerPreferences(
            mode=runtime_mode,
            llm_id=self.model,
            extra_tool_server_ids=self.extra_tool_server_ids,
            disabled_mcp_server_ids=self.disabled_mcp_server_ids,
        )

    async def _update_chat_preferences(self, *, runtime_mode: str) -> None:
        assert self.manager is not None
        assert self.chat_id is not None
        chat = await self.manager.chat_repository.update_chat(
            self.chat_id,
            composer_preferences=self._composer_preferences(runtime_mode),
            user_id=self.user_id,
            user_email=self.user_email,
        )
        agent = self.manager.chat_agents.get(self.chat_id)
        if agent is not None:
            # What was stored (normalized) is what the next build reads, so it
            # is what the live agent is compared against — as in the HTTP handler.
            agent.invalidate_for_preferences(chat.metadata.get("composer_preferences"))

    def _require_initialized(self) -> None:
        if self.manager is None or self.chat_id is None:
            raise CairnlyConfigurationError("Worker has not been initialized.")

    async def _resolve_approval_request(self, event: dict[str, Any]) -> None:
        request_id = event.get("request_id")
        if not isinstance(request_id, str) or not request_id:
            raise RuntimeError("approval_required: approval request did not include request_id.")

        _write_response({"ok": True, "approval_request": event})

        line = await asyncio.to_thread(sys.stdin.readline)
        if line == "":
            raise RuntimeError("approval_required: stdin closed while waiting for approval.")
        try:
            raw = json.loads(line)
        except json.JSONDecodeError as exc:
            raise RuntimeError("approval_required: malformed approval response.") from exc
        if not isinstance(raw, dict):
            raise RuntimeError("approval_required: approval response must be an object.")
        if raw.get("command") != "approval_response":
            raise RuntimeError("approval_required: expected approval_response command.")
        if raw.get("request_id") != request_id:
            raise RuntimeError("approval_required: approval response request_id mismatch.")

        try:
            response = ApprovalResponseMessage.model_validate(
                {
                    "request_id": request_id,
                    "decisions": raw.get("decisions") or {},
                    "answers": raw.get("answers") or {},
                }
            )
        except Exception as exc:
            raise RuntimeError("approval_required: invalid approval response.") from exc
        if not resolve_approval(request_id, response):
            raise RuntimeError("approval_required: approval request was no longer pending.")


async def _serve() -> None:
    worker = WorkerState()
    while True:
        line = await asyncio.to_thread(sys.stdin.readline)
        if line == "":
            await worker.close()
            return
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise ValueError("request must be a JSON object")
            command = request.get("command")
            if command == "initialize":
                data = await worker.initialize(request)
            elif command == "prompt":
                data = await worker.prompt(request)
            elif command == "prompt_stream":
                data = await worker.prompt_stream(request)
            elif command == "set_mode":
                data = await worker.set_mode(request)
            elif command == "set_model":
                data = await worker.set_model(request)
            elif command == "toggle_mcp_server":
                data = await worker.toggle_mcp_server(request)
            elif command == "server_info":
                data = await worker.server_info()
            elif command == "reset_session":
                data = await worker.reset_session()
            elif command == "close":
                data = await worker.close()
                _write_response({"ok": True, "data": data})
                return
            else:
                raise ValueError(f"Unknown worker command: {command!r}")
            _write_response({"ok": True, "data": data})
        except Exception as exc:
            _write_response({"ok": False, "error": _error_payload(exc)})


def _write_response(payload: dict[str, Any]) -> None:
    _PROTOCOL_STDOUT.write(json.dumps(payload, separators=(",", ":")) + "\n")
    _PROTOCOL_STDOUT.flush()


def _error_payload(exc: Exception) -> dict[str, Any]:
    message = str(exc)
    if message.startswith("approval_required:"):
        code = "approval_required"
        message = message.removeprefix("approval_required:").strip()
    elif message.startswith("elicitation_required:"):
        code = "elicitation_required"
        message = message.removeprefix("elicitation_required:").strip()
    elif isinstance(exc, CairnlyConfigurationError):
        code = "configuration_error"
    elif isinstance(exc, json.JSONDecodeError | ValueError):
        code = "protocol_error"
    else:
        code = "prompt_error"
    print(traceback.format_exc(), file=sys.stderr)
    return {"code": code, "message": message}


def _required_str(request: dict[str, Any], key: str) -> str:
    value = request.get(key)
    if not isinstance(value, str) or not value.strip():
        raise CairnlyConfigurationError(f"Worker request is missing {key!r}.")
    return value


def _optional_str(request: dict[str, Any], key: str) -> str | None:
    value = request.get(key)
    if value is None:
        return None
    if not isinstance(value, str):
        raise CairnlyConfigurationError(f"Worker request field {key!r} must be a string.")
    stripped = value.strip()
    return stripped or None


def _required_path(request: dict[str, Any], key: str) -> Path:
    return Path(_required_str(request, key)).expanduser().resolve()


def _optional_str_list(request: dict[str, Any], key: str) -> list[str]:
    value = request.get(key)
    if value is None:
        return []
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        raise CairnlyConfigurationError(f"Worker request field {key!r} must be a string list.")
    return list(value)


def _sdk_instructions(extra: str | None) -> str:
    if not extra:
        return DEFAULT_SDK_INSTRUCTIONS.strip()
    return f"{DEFAULT_SDK_INSTRUCTIONS.strip()}\n\nCaller instructions.\n\n{extra.strip()}"


def _extract_text_and_ids(
    events: list[dict[str, Any]]
) -> tuple[str, str | None, str | None]:
    text = "".join(
        str(event.get("text") or "")
        for event in events
        if event.get("type") == "text_delta"
    )
    committed_message_id: str | None = None
    user_message_id: str | None = None
    for event in events:
        if event.get("type") != "committed_message":
            continue
        message = event.get("message")
        if isinstance(message, dict):
            committed_message_id = (
                message.get("message_id")
                if isinstance(message.get("message_id"), str)
                else committed_message_id
            )
            content = message.get("content")
            if isinstance(content, str):
                text = content
        user_message = event.get("user_message")
        if isinstance(user_message, dict) and isinstance(user_message.get("message_id"), str):
            user_message_id = user_message["message_id"]
    return text, committed_message_id, user_message_id


def main() -> None:
    asyncio.run(_serve())


if __name__ == "__main__":
    main()
