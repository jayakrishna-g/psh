"""Harbor external-agent adapter for the Cairnly runtime SDK."""

from __future__ import annotations

import asyncio
import os
import tempfile
from importlib import metadata
from pathlib import Path
from typing import Any, cast

from cairnly_runtime.client import CairnlyAgent, cairnly
from cairnly_runtime.types import (
    PromptResult,
    ToolPermissionDecision,
    ToolPermissionRequest,
    CairnlyMode,
)

try:  # pragma: no cover - exercised when Harbor is installed.
    from harbor.agents.base import BaseAgent as _HarborBaseAgent
except ImportError:  # pragma: no cover - lightweight fallback for local tests.

    class _HarborBaseAgent:
        """Small Harbor BaseAgent-compatible fallback used when Harbor is absent."""

        logs_dir: Path
        model_name: str | None
        session_id: str | None = None
        context_id: Any | None = None
        SUPPORTS_ATIF = False
        SUPPORTS_WINDOWS = False

        def __init__(
            self,
            logs_dir: Path,
            model_name: str | None = None,
            logger: Any | None = None,
            mcp_servers: list[Any] | None = None,
            skills_dir: str | None = None,
            *_args: Any,
            extra_env: dict[str, str] | None = None,
            **_kwargs: Any,
        ) -> None:
            self.logs_dir = Path(logs_dir)
            self.model_name = model_name
            self.logger = logger
            self.mcp_servers = mcp_servers or []
            self.skills_dir = skills_dir
            self._extra_env = dict(extra_env or {})

        @property
        def extra_env(self) -> dict[str, str]:
            return dict(self._extra_env)


class CairnlyHarborAgent(_HarborBaseAgent):
    """Harbor external agent that runs Cairnly against a synced local workspace."""

    SUPPORTS_WINDOWS = False
    SUPPORTS_ATIF = False

    def __init__(
        self,
        *args: Any,
        mode: CairnlyMode | None = None,
        api_key: str | None = None,
        workspace_path: str | None = None,
        prompt_timeout_seconds: float | None = None,
        sync_back: bool = True,
        instructions: str | None = None,
        auto_approve: bool | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(*args, **kwargs)
        # The environment value is passed through as given, like the argument.
        self.mode: CairnlyMode = mode or cast(CairnlyMode, os.getenv("CAIRNLY_HARBOR_MODE", "full_access"))
        self.api_key = api_key or os.getenv("CAIRNLY_API_KEY")
        self.workspace_path = workspace_path or os.getenv("CAIRNLY_HARBOR_WORKSPACE")
        self.prompt_timeout_seconds = prompt_timeout_seconds
        self.sync_back = sync_back
        self.instructions = instructions or os.getenv("CAIRNLY_HARBOR_INSTRUCTIONS")
        self.auto_approve = (
            auto_approve
            if auto_approve is not None
            else _truthy_env(os.getenv("CAIRNLY_HARBOR_AUTO_APPROVE"), default=True)
        )
        self._remote_workspace: str | None = None
        self._local_workspace: Path | None = None
        self._workspace_tmpdir: tempfile.TemporaryDirectory[str] | None = None
        self._agent: CairnlyAgent | None = None

    @staticmethod
    def name() -> str:
        return "cairnly-runtime"

    def version(self) -> str | None:
        try:
            return metadata.version("cairnly-local-runtime")
        except metadata.PackageNotFoundError:
            return None

    async def setup(self, environment: Any) -> None:
        """Prepare the synced workspace and Cairnly handle for the trial run."""

        Path(self.logs_dir).mkdir(parents=True, exist_ok=True)
        await self._prepare(environment)

    async def run(self, instruction: str, environment: Any, context: Any) -> None:
        """Run Cairnly and sync the prepared workspace back to Harbor."""

        await self._ensure_prepared(environment)
        agent = self._require_agent()
        local_workspace = self._require_local_workspace()
        remote_workspace = self._require_remote_workspace()
        result: PromptResult | None = None
        force_closed = False

        try:
            result = await agent.aprompt(
                instruction,
                timeout=self.prompt_timeout_seconds,
            )
        except asyncio.CancelledError:
            force_closed = True
            agent.close(force=True)
            raise
        finally:
            try:
                if not force_closed:
                    await agent.aclose()
            finally:
                try:
                    if self.sync_back:
                        await environment.upload_dir(local_workspace, remote_workspace)
                finally:
                    self._cleanup_prepared_workspace()

        if result is not None:
            self._populate_context(context, result, remote_workspace)

    async def _prepare(self, environment: Any) -> None:
        self._cleanup_prepared_workspace()

        remote_workspace = await self._resolve_remote_workspace(environment)
        model = self._resolve_model()
        self._resolve_auth()
        data_dir = Path(self.logs_dir) / "cairnly-runtime-data"
        data_dir.mkdir(parents=True, exist_ok=True)

        tmpdir = tempfile.TemporaryDirectory(prefix="cairnly-harbor-workspace-")
        local_workspace = Path(tmpdir.name) / "workspace"
        try:
            local_workspace.mkdir(parents=True, exist_ok=True)
            await environment.download_dir(remote_workspace, local_workspace)
            agent = cairnly(
                workspace=local_workspace,
                cwd=local_workspace,
                data_dir=data_dir,
                mode=self.mode,
                model=model,
                api_key=self.api_key,
                instructions=self._instructions(remote_workspace),
                title=self._title(environment),
                permission_callback=self._permission_callback,
            )
        except Exception:
            tmpdir.cleanup()
            raise

        self._remote_workspace = remote_workspace
        self._local_workspace = local_workspace
        self._workspace_tmpdir = tmpdir
        self._agent = agent

    async def _ensure_prepared(self, environment: Any) -> None:
        if (
            self._agent is None
            or self._local_workspace is None
            or self._remote_workspace is None
        ):
            await self._prepare(environment)

    def _cleanup_prepared_workspace(self) -> None:
        self._agent = None
        self._remote_workspace = None
        self._local_workspace = None
        if self._workspace_tmpdir is not None:
            self._workspace_tmpdir.cleanup()
            self._workspace_tmpdir = None

    def _require_agent(self) -> CairnlyAgent:
        if self._agent is None:
            raise RuntimeError("Cairnly Harbor agent has not been prepared.")
        return self._agent

    def _require_local_workspace(self) -> Path:
        if self._local_workspace is None:
            raise RuntimeError("Cairnly Harbor local workspace has not been prepared.")
        return self._local_workspace

    def _require_remote_workspace(self) -> str:
        if self._remote_workspace is None:
            raise RuntimeError("Cairnly Harbor remote workspace has not been prepared.")
        return self._remote_workspace

    async def _resolve_remote_workspace(self, environment: Any) -> str:
        if self.workspace_path:
            return self.workspace_path

        task_config = getattr(environment, "task_env_config", None)
        workdir = getattr(task_config, "workdir", None)
        if isinstance(workdir, str) and workdir.strip():
            return workdir.strip()

        result = await environment.exec("pwd")
        if getattr(result, "return_code", 1) != 0:
            output = getattr(result, "stderr", None) or getattr(result, "stdout", None) or ""
            raise RuntimeError(f"Unable to resolve Harbor workdir: {output}")
        stdout = getattr(result, "stdout", None)
        if not isinstance(stdout, str) or not stdout.strip():
            raise RuntimeError("Unable to resolve Harbor workdir: pwd returned no output.")
        return stdout.strip().splitlines()[-1]

    def _resolve_model(self) -> str:
        model = self.model_name or os.getenv("CAIRNLY_LLM_ID")
        if not model:
            raise RuntimeError("Cairnly model is required. Pass Harbor --model or set CAIRNLY_LLM_ID.")
        return model

    def _resolve_auth(self) -> None:
        if not self.api_key:
            raise RuntimeError("Cairnly API key is required. Set CAIRNLY_API_KEY.")

    def _instructions(self, remote_workspace: str) -> str:
        base = (
            "You are running as a Harbor external agent through the Cairnly runtime SDK.\n"
            f"The editable workspace is a synced local copy of Harbor workdir {remote_workspace!r}.\n"
            "Make all task changes in the local workspace; they will be uploaded back to Harbor."
        )
        if not self.instructions:
            return base
        return f"{base}\n\nHarbor adapter instructions.\n\n{self.instructions.strip()}"

    def _permission_callback(
        self,
        request: ToolPermissionRequest,
    ) -> ToolPermissionDecision:
        if self.auto_approve:
            return ToolPermissionDecision(approved=True)
        return ToolPermissionDecision(
            approved=False,
            message=f"Harbor auto-approval disabled for {request.tool_name}.",
        )

    @staticmethod
    def _title(environment: Any) -> str:
        name = getattr(environment, "environment_name", None)
        return f"Harbor: {name}" if isinstance(name, str) and name else "Harbor"

    @staticmethod
    def _populate_context(context: Any, result: PromptResult, remote_workspace: str) -> None:
        usage = result.usage or {}
        context.n_input_tokens = _first_int(
            usage,
            "input_tokens",
            "prompt_tokens",
            "n_input_tokens",
        )
        context.n_cache_tokens = _first_int(
            usage,
            "cache_tokens",
            "cached_tokens",
            "cached_input_tokens",
            "cache_read_input_tokens",
            "n_cache_tokens",
        )
        context.n_output_tokens = _first_int(
            usage,
            "output_tokens",
            "completion_tokens",
            "n_output_tokens",
        )
        cost = usage.get("cost_usd")
        if isinstance(cost, int | float):
            context.cost_usd = float(cost)

        metadata_payload = {
            "agent": CairnlyHarborAgent.name(),
            "chat_id": result.chat_id,
            "remote_workspace": remote_workspace,
            "committed_message_id": result.committed_message_id,
            "user_message_id": result.user_message_id,
            "event_count": len(result.events),
            "text": result.text,
        }
        existing = getattr(context, "metadata", None)
        if isinstance(existing, dict):
            context.metadata = {**existing, "cairnly_runtime": metadata_payload}
        else:
            context.metadata = {"cairnly_runtime": metadata_payload}


def _first_int(data: dict[str, Any], *keys: str) -> int | None:
    for key in keys:
        value = data.get(key)
        if isinstance(value, bool):
            continue
        if isinstance(value, int):
            return value
        if isinstance(value, float) and value.is_integer():
            return int(value)
    return None


def _truthy_env(value: str | None, *, default: bool) -> bool:
    if value is None or not value.strip():
        return default
    return value.strip().lower() not in {"0", "false", "no", "off"}
