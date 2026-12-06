"""Codex as a native adapter: found on PATH or from Settings › Agents, spoken to directly."""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING, Any

import structlog
from cairnly_sdk.core.errors import describe_exception

from local_runtime.acp.answer_cache import AnswerCache
from local_runtime.acp.native.base import NativeAdapter, NativeLocation
from local_runtime.acp.native.codex.client import CodexAppServer
from local_runtime.acp.native.codex.discovery import app_server_config, find_codex
from local_runtime.acp.native.codex.options import ACCEPT_MODES, codex_options

if TYPE_CHECKING:
    from local_runtime.acp.config import AcpHarnessConfig
    from local_runtime.acp.external import ExternalChatAgent
    from local_runtime.acp.options import HarnessOption
    from local_runtime.acp.registry import AgentCheck, AuthMethod, UsageLimit

logger = structlog.get_logger(__name__)


def window_name(minutes: object) -> str:
    """A rate-limit window by its length: "5-hour limit", "Weekly limit"."""
    if not isinstance(minutes, int) or minutes <= 0:
        return "Usage limit"
    if minutes % 10080 == 0:
        weeks = minutes // 10080
        return "Weekly limit" if weeks == 1 else f"{weeks}-week limit"
    if minutes % 1440 == 0:
        days = minutes // 1440
        return "Daily limit" if days == 1 else f"{days}-day limit"
    if minutes % 60 == 0:
        return f"{minutes // 60}-hour limit"
    return f"{minutes}-minute limit"


# Model listings change rarely; one per binary per ten minutes.
MODELS_TTL_SECONDS = 600
DEVICE_SIGN_IN = "chatgpt-device"
# A device code is good for 15 minutes.
DEVICE_SIGN_IN_TIMEOUT_SECONDS = 15 * 60


class CodexAdapter(NativeAdapter):
    id = "codex"
    label = "Codex"
    description = "OpenAI's coding agent, through its own app-server protocol."
    icon = "https://cdn.agentclientprotocol.com/registry/v1/latest/codex-acp.svg"
    website = "https://github.com/openai/codex"
    history_modes = ("compact", "edit", "regenerate")
    # The official installers (Settings › Agents types one into a terminal).
    accept_modes = ACCEPT_MODES
    account_env = "CODEX_HOME"
    install_commands = {
        "posix": "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
        "win32": "npm install -g @openai/codex",
    }

    def __init__(self, *, data_dir: Path | None) -> None:
        super().__init__(data_dir=data_dir)
        self._models: AnswerCache[list[dict]] = AnswerCache(MODELS_TTL_SECONDS)
        # A device-code sign-in waiting for the user to finish it.
        self._sign_in: asyncio.Task[None] | None = None

    def locate(self) -> NativeLocation:
        binary, source = find_codex(self.data_dir)
        if binary is None:
            return NativeLocation(
                config=None,
                reason="Codex was not found: install it, or add Codex in Settings › Agents",
            )
        return NativeLocation(config=app_server_config(binary), details={"source": source})

    def located_at(self, binary: Path) -> NativeLocation:
        return NativeLocation(config=app_server_config(binary), details={"source": "settings"})

    def chat_agent_class(self) -> type[ExternalChatAgent]:
        from local_runtime.acp.native.codex.chat import CodexChatAgent

        return CodexChatAgent

    async def _models_for(self, location: NativeLocation, cwd: Path) -> list[dict]:
        assert location.config is not None
        config = location.config.model_copy(update={"cwd": cwd})

        async def load() -> list[dict]:
            async with CodexAppServer(config) as server:
                return await server.models()

        return await self._models.get(location.config.answer_key, load)

    async def probe_options(
        self, location: NativeLocation, *, cwd: Path, picks: Mapping[str, str | bool]
    ) -> list[HarnessOption]:
        return codex_options(await self._models_for(location, cwd), picks)

    def _auth_methods(self, location: NativeLocation) -> list[AuthMethod]:
        from local_runtime.acp.registry import AuthMethod, shell_command

        command = location.config.command if location.config else "codex"
        return [
            AuthMethod(
                id=DEVICE_SIGN_IN,
                name="Sign in with a code",
                description="Shows a one-time code to enter on a ChatGPT page, on any device",
                type="agent",
            ),
            AuthMethod(
                id="codex-login",
                name="Sign in from a terminal",
                description="Runs `codex login`, which opens a browser on this machine",
                type="terminal",
                command=shell_command(
                    command,
                    ["login"],
                    self.login_env(location.config) if location.config else {},
                ),
            ),
        ]

    async def check(
        self, location: NativeLocation, *, cwd: Path, sign_in_with: str | None = None
    ) -> AgentCheck:
        from local_runtime.acp.registry import AgentCheck

        if location.config is None:
            return AgentCheck(ready=False, error=location.reason)
        methods = self._auth_methods(location)
        config = location.config.model_copy(update={"cwd": cwd})
        if sign_in_with == DEVICE_SIGN_IN:
            return await self._start_device_sign_in(config, methods)
        try:
            async with CodexAppServer(config) as server:
                account = await server.account()
                agent = server.initialize_result.get("userAgent")
                usage = await self._usage(server) if account.get("account") else []
        except Exception as error:
            return AgentCheck(ready=False, error=describe_exception(error), auth_methods=methods)
        version = (
            str(agent).split("/", 1)[1].split(" ", 1)[0] if agent and "/" in str(agent) else None
        )
        if not account.get("account") and account.get("requiresOpenaiAuth"):
            return AgentCheck(
                ready=False,
                needs_sign_in=True,
                error="Codex is not signed in",
                agent_name=self.label,
                agent_version=version,
                auth_methods=methods,
            )
        signed_in_as = account.get("account")
        details: dict[str, Any] = signed_in_as if isinstance(signed_in_as, dict) else {}
        plan = details.get("planType") or ("API key" if details.get("type") == "apiKey" else None)
        return AgentCheck(
            ready=True,
            agent_name=self.label,
            agent_version=version,
            account=details.get("email") or None,
            plan=str(plan).capitalize() if plan and plan != "API key" else plan,
            auth_methods=methods,
            usage=usage,
        )

    @staticmethod
    async def _usage(server: CodexAppServer) -> list[UsageLimit]:
        """The account's rate-limit windows (a 5-hour and a weekly one, by plan)."""
        from local_runtime.acp.registry import UsageLimit

        try:
            limits = (await server.request("account/rateLimits/read", {}) or {}).get("rateLimits")
        except Exception as error:
            logger.info("codex_rate_limits_unavailable", error=describe_exception(error))
            return []
        usage = []
        for window in (limits or {}).get("primary"), (limits or {}).get("secondary"):
            if not isinstance(window, dict) or window.get("usedPercent") is None:
                continue
            usage.append(
                UsageLimit(
                    name=window_name(window.get("windowDurationMins")),
                    used_percent=float(window["usedPercent"]),
                    resets_at=window.get("resetsAt"),
                )
            )
        return usage

    async def _start_device_sign_in(
        self, config: AcpHarnessConfig, methods: list[AuthMethod]
    ) -> AgentCheck:
        """Start ChatGPT's device-code sign-in and return the code; finish it in the background.

        A device code works whichever machine runs the Space: the user opens
        the page on theirs. The app-server stays up until Codex says the
        sign-in completed (or it times out), then saves the login itself.
        """
        from local_runtime.acp.registry import AgentCheck, SignInPrompt

        await self._cancel_sign_in()
        done = asyncio.Event()

        async def on_notification(method: str, params: dict) -> None:
            if method == "account/login/completed":
                done.set()

        server = CodexAppServer(config, on_notification=on_notification)
        try:
            await server.start()
            started = await server.request("account/login/start", {"type": "chatgptDeviceCode"})
        except Exception as error:
            await server.close()
            return AgentCheck(ready=False, error=describe_exception(error), auth_methods=methods)

        async def finish() -> None:
            try:
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(done.wait(), DEVICE_SIGN_IN_TIMEOUT_SECONDS)
            finally:
                await server.close()

        self._sign_in = asyncio.create_task(finish(), name="codex-device-sign-in")
        return AgentCheck(
            ready=False,
            needs_sign_in=True,
            error="Finish signing in with ChatGPT, then check again",
            agent_name=self.label,
            auth_methods=methods,
            sign_in_prompt=SignInPrompt(
                url=str(started.get("verificationUrl") or ""), code=started.get("userCode")
            ),
        )

    async def _cancel_sign_in(self) -> None:
        task, self._sign_in = self._sign_in, None
        if task is not None and not task.done():
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
