"""Claude as a native adapter: the user's own Claude Code, signed in as they signed it in."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING, Any

from cairnly_sdk.core.errors import describe_exception

from local_runtime.acp.answer_cache import AnswerCache
from local_runtime.acp.native.agent_sdk.options import ACCEPT_MODES
from local_runtime.acp.native.base import NativeAdapter, NativeLocation
from local_runtime.acp.native.claude.discovery import claude_config, find_claude
from local_runtime.acp.native.claude.options import claude_options

if TYPE_CHECKING:
    from local_runtime.acp.external import ExternalChatAgent
    from local_runtime.acp.options import HarnessOption
    from local_runtime.acp.registry import AgentCheck

# What Claude Code reports at startup changes rarely; once per ten minutes.
INFO_TTL_SECONDS = 600
# How Claude Code names the ways it can be signed in (``account.tokenSource``).
_SIGNED_OUT = {None, "", "none"}
AUTH_STATUS_TIMEOUT_SECONDS = 15.0


def signed_in(account: Mapping[str, Any]) -> bool:
    """Whether the account Claude Code reports at startup is signed in.

    Older versions name how (``tokenSource``, ``apiKeySource``); newer ones
    drop ``tokenSource`` and give the account itself (email, plan).
    """
    if account.get("apiKeySource") or account.get("email") or account.get("subscriptionType"):
        return True
    return account.get("tokenSource") not in _SIGNED_OUT


async def auth_status(binary: str, env: Mapping[str, str]) -> bool | None:
    """``claude auth status``: whether Claude Code is signed in; None when it cannot say."""
    process = None
    try:
        process = await asyncio.create_subprocess_exec(
            binary,
            "auth",
            "status",
            "--json",
            env={**os.environ, **env},
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await asyncio.wait_for(process.communicate(), AUTH_STATUS_TIMEOUT_SECONDS)
        status = json.loads(out)
    except Exception:
        if process is not None and process.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                process.kill()
        return None
    logged_in = status.get("loggedIn") if isinstance(status, dict) else None
    return logged_in if isinstance(logged_in, bool) else None


def subscription_label(account: Mapping[str, Any]) -> str | None:
    """ "Claude Max", "API key"…: how this Claude Code is signed in, for Settings."""
    kind = str(account.get("subscriptionType") or "").strip()
    if kind:
        words = kind.replace("_", " ").replace("-", " ").split()
        label = " ".join(word.capitalize() for word in words)
        return label if label.lower().startswith("claude") else f"Claude {label}"
    source = str(account.get("tokenSource") or account.get("apiKeySource") or "")
    if "api" in source.lower() or "key" in source.lower():
        return "API key"
    return None


async def server_info(binary: str, cwd: Path, env: Mapping[str, str]) -> dict[str, Any]:
    """What Claude Code reports when it starts (models, account, commands): no model call."""
    from claude_agent_sdk import ClaudeAgentOptions, ClaudeSDKClient

    options = ClaudeAgentOptions(cli_path=binary, cwd=str(cwd), env=dict(env))
    async with ClaudeSDKClient(options=options) as client:
        info = await client.get_server_info()
    return info or {}


class ClaudeAdapter(NativeAdapter):
    id = "claude"
    # Anthropic's branding rules: "Claude Agent", never "Claude Code".
    label = "Claude Agent"
    description = "Anthropic's coding agent, through your own Claude Code and its Agent SDK."
    icon = "https://cdn.agentclientprotocol.com/registry/v1/latest/claude-acp.svg"
    website = "https://docs.anthropic.com/en/docs/claude-code/sdk"
    history_modes = ("compact", "edit", "regenerate")
    # The official installers (Settings › Agents types one into a terminal).
    accept_modes = ACCEPT_MODES
    account_env = "CLAUDE_CONFIG_DIR"
    install_commands = {
        "posix": "curl -fsSL https://claude.ai/install.sh | bash",
        "win32": "irm https://claude.ai/install.ps1 | iex",
    }

    def __init__(self, *, data_dir: Path | None) -> None:
        super().__init__(data_dir=data_dir)
        self._info: AnswerCache[dict[str, Any]] = AnswerCache(INFO_TTL_SECONDS)

    def locate(self) -> NativeLocation:
        binary = find_claude()
        if binary is None:
            return NativeLocation(config=None, reason="Claude Code was not found: install it first")
        return self.located_at(binary)

    def located_at(self, binary: Path) -> NativeLocation:
        return NativeLocation(config=claude_config(binary))

    def chat_agent_class(self) -> type[ExternalChatAgent]:
        from local_runtime.acp.native.claude.chat import ClaudeChatAgent

        return ClaudeChatAgent

    async def _server_info(
        self, location: NativeLocation, cwd: Path, *, fresh: bool
    ) -> dict[str, Any]:
        assert location.config is not None
        config = location.config
        return await self._info.get(
            config.answer_key,
            lambda: server_info(config.command, cwd, config.env),
            fresh=fresh,
        )

    async def probe_options(
        self, location: NativeLocation, *, cwd: Path, picks: Mapping[str, str | bool]
    ) -> list[HarnessOption]:
        info = await self._server_info(location, cwd, fresh=False)
        return claude_options(info.get("models") or [], picks)

    async def check(
        self, location: NativeLocation, *, cwd: Path, sign_in_with: str | None = None
    ) -> AgentCheck:
        from local_runtime.acp.registry import AgentCheck, AuthMethod, AuthVariable, shell_command

        if location.config is None:
            return AgentCheck(ready=False, error=location.reason)
        sign_in = [
            AuthMethod(
                id="claude-login",
                name="Sign in to Claude",
                description=(
                    "Runs `claude auth login`: it opens a browser, or shows a link and asks "
                    "for the code that page gives you"
                ),
                type="terminal",
                command=shell_command(
                    location.config.command,
                    ["auth", "login"],
                    self.login_env(location.config),
                ),
            ),
            AuthMethod(
                id="claude-token",
                name="Use a token",
                description=(
                    "For a machine with no browser: run `claude setup-token` wherever you can "
                    "sign in, and paste the token here"
                ),
                type="env_var",
                vars=[AuthVariable(name="CLAUDE_CODE_OAUTH_TOKEN", label="Token")],
            ),
        ]
        status = asyncio.create_task(auth_status(location.config.command, location.config.env))
        try:
            info = await self._server_info(location, cwd, fresh=True)
        except Exception as error:
            status.cancel()
            return AgentCheck(ready=False, error=describe_exception(error), auth_methods=sign_in)
        raw_account = info.get("account")
        account: dict[str, Any] = raw_account if isinstance(raw_account, dict) else {}
        version = info.get("claude_code_version")
        # The CLI's own answer when it has one; the startup account otherwise.
        logged_in = await status
        if not (signed_in(account) if logged_in is None else logged_in):
            return AgentCheck(
                ready=False,
                needs_sign_in=True,
                error="Claude Code is not signed in",
                agent_name=self.label,
                agent_version=version,
                auth_methods=sign_in,
            )
        label = subscription_label(account)
        email = account.get("email")
        return AgentCheck(
            ready=True,
            agent_name=f"{self.label} ({label})" if label else self.label,
            agent_version=version,
            account=email if isinstance(email, str) and email else None,
            plan=label,
            auth_methods=sign_in,
        )
