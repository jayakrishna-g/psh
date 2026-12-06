"""Qoder as a native adapter: the user's own ``qodercli``, signed in as they signed it in."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING, Any

import structlog
from cairnly_sdk.core.errors import describe_exception

from local_runtime.acp.answer_cache import AnswerCache
from local_runtime.acp.native.agent_sdk.options import ACCEPT_MODES
from local_runtime.acp.native.base import NativeAdapter, NativeLocation
from local_runtime.acp.native.qoder import sdk
from local_runtime.acp.native.qoder.discovery import find_qodercli, qoder_config
from local_runtime.acp.native.qoder.options import qoder_options

if TYPE_CHECKING:
    from local_runtime.acp.external import ExternalChatAgent
    from local_runtime.acp.options import HarnessOption
    from local_runtime.acp.registry import AgentCheck, UsageLimit

logger = structlog.get_logger(__name__)

# What qodercli reports at startup changes rarely; once per ten minutes.
INFO_TTL_SECONDS = 600
SERVER_INFO_TIMEOUT_SECONDS = 30
VERSION_TIMEOUT_SECONDS = 10.0
_SIGN_IN = re.compile(r"auth|log ?in|sign ?in|credential|token|unauthori", re.IGNORECASE)


def plan_label(account: Mapping[str, Any]) -> str | None:
    """ "Free", "Pro"…: the account's plan, for Settings."""
    kind = str(account.get("subscriptionType") or "").strip()
    return kind.replace("_", " ").title() if kind else None


def usage_limits(info: Mapping[str, Any]) -> list[UsageLimit]:
    """The account's credits used, as Settings draws usage bars."""
    from local_runtime.acp.registry import UsageLimit

    used = info.get("totalUsagePercentage")
    if not isinstance(used, int | float) or isinstance(used, bool):
        return []
    return [UsageLimit(name="Credits", used_percent=float(used))]


async def cli_version(binary: str) -> str | None:
    try:
        process = await asyncio.create_subprocess_exec(
            binary,
            "--version",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await asyncio.wait_for(process.communicate(), VERSION_TIMEOUT_SECONDS)
    except Exception:
        return None
    return out.decode(errors="replace").strip().splitlines()[0] if out.strip() else None


async def server_info(
    module: Any, binary: str, cwd: Path, env: Mapping[str, str]
) -> tuple[dict[str, Any], dict[str, Any]]:
    """What qodercli reports when it starts, and the account's usage: no model call."""
    from local_runtime.acp.native.qoder.chat import cli_login

    options = module.QoderAgentOptions(
        cli_path=binary, cwd=str(cwd), env=dict(env), auth=cli_login(module)
    )
    # Signed out, qodercli can wait for a login and never answer.
    async with asyncio.timeout(SERVER_INFO_TIMEOUT_SECONDS):
        async with module.QoderSDKClient(options=options) as client:
            info = await client.get_server_info() or {}
            try:
                usage = await client.get_usage_info() or {}
            except Exception as error:
                logger.info("qoder_usage_unavailable", error=describe_exception(error))
                usage = {}
        return info, usage


class QoderAdapter(NativeAdapter):
    # ``qoder`` is Qoder's ACP entry; this is the same agent through its SDK.
    id = "qoder-sdk"
    label = "Qoder Agent"
    description = (
        "Qoder's coding agent, through your own qodercli and Qoder's Agent SDK "
        "(fetched when turned on; the Qoder Product Service Terms apply)."
    )
    icon = "https://cdn.agentclientprotocol.com/registry/v1/latest/qoder.svg"
    website = "https://docs.qoder.com"
    history_modes = ("compact", "edit", "regenerate")
    # The official installers (Settings › Agents types one into a terminal).
    accept_modes = ACCEPT_MODES
    account_env = "QODER_CONFIG_DIR"
    install_commands = {
        "posix": "curl -fsSL https://qoder.com/install | bash",
        "win32": "irm https://qoder.com/install.ps1 | iex",
    }

    def __init__(self, *, data_dir: Path | None) -> None:
        super().__init__(data_dir=data_dir)
        self._info: AnswerCache[tuple[dict[str, Any], dict[str, Any]]] = AnswerCache(
            INFO_TTL_SECONDS
        )

    def locate(self) -> NativeLocation:
        binary = find_qodercli()
        if binary is None:
            return NativeLocation(config=None, reason="qodercli was not found: install Qoder first")
        return self.located_at(binary)

    def located_at(self, binary: Path) -> NativeLocation:
        return NativeLocation(config=qoder_config(binary))

    def chat_agent_class(self) -> type[ExternalChatAgent]:
        from local_runtime.acp.native.qoder.chat import QoderChatAgent

        return QoderChatAgent

    async def _server_info(
        self, location: NativeLocation, cwd: Path, *, fresh: bool
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        assert location.config is not None
        config = location.config

        async def load() -> tuple[dict[str, Any], dict[str, Any]]:
            module = await sdk.ensure(self.data_dir)
            return await server_info(module, config.command, cwd, config.env)

        return await self._info.get(config.answer_key, load, fresh=fresh)

    async def probe_options(
        self, location: NativeLocation, *, cwd: Path, picks: Mapping[str, str | bool]
    ) -> list[HarnessOption]:
        info, _ = await self._server_info(location, cwd, fresh=False)
        return qoder_options(info.get("models") or [], picks)

    async def check(
        self, location: NativeLocation, *, cwd: Path, sign_in_with: str | None = None
    ) -> AgentCheck:
        from local_runtime.acp.registry import AgentCheck, AuthMethod, AuthVariable, shell_command

        if location.config is None:
            return AgentCheck(ready=False, error=location.reason)
        sign_in = [
            AuthMethod(
                id="qoder-login",
                name="Sign in to Qoder",
                description="Runs `qodercli login` in a terminal",
                type="terminal",
                command=shell_command(
                    location.config.command, ["login"], self.login_env(location.config)
                ),
            ),
            AuthMethod(
                id="qoder-token",
                name="Use a personal access token",
                description="For a machine with no browser: paste a token from your Qoder account",
                type="env_var",
                vars=[AuthVariable(name="QODER_PERSONAL_ACCESS_TOKEN", label="Token")],
            ),
        ]
        version = await cli_version(location.config.command)
        try:
            info, usage = await self._server_info(location, cwd, fresh=True)
        except sdk.QoderSdkUnavailable as error:
            return AgentCheck(ready=False, error=str(error), agent_version=version)
        except TimeoutError:
            return AgentCheck(
                ready=False,
                needs_sign_in=True,
                error="Qoder did not answer: it may not be signed in",
                agent_name=self.label,
                agent_version=version,
                auth_methods=sign_in,
            )
        except Exception as error:
            message = describe_exception(error)
            return AgentCheck(
                ready=False,
                needs_sign_in=bool(_SIGN_IN.search(message)),
                error=message,
                agent_name=self.label,
                agent_version=version,
                auth_methods=sign_in,
            )
        raw_account = info.get("account")
        account: dict[str, Any] = raw_account if isinstance(raw_account, dict) else {}
        if not account.get("userId"):
            return AgentCheck(
                ready=False,
                needs_sign_in=True,
                error="Qoder is not signed in",
                agent_name=self.label,
                agent_version=version,
                auth_methods=sign_in,
            )
        plan = plan_label(account)
        return AgentCheck(
            ready=True,
            agent_name=f"{self.label} ({plan})" if plan else self.label,
            agent_version=version,
            plan=plan,
            auth_methods=sign_in,
            usage=usage_limits(usage),
        )
