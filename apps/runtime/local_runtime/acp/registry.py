"""Runtime-owned execution harness catalog: presets, overrides and Settings › Agents.

Launch settings come only from trusted runtime configuration or the user's own
Settings › Agents entries, never from a chat or a model.
"""

from __future__ import annotations

import asyncio
import builtins
import contextlib
import os
import re
import shlex
import shutil
import subprocess
from collections.abc import Mapping, Sequence
from dataclasses import replace
from pathlib import Path
from typing import Any, Literal

import structlog
from pydantic import BaseModel
from cairnly_sdk.core.errors import describe_exception

from local_runtime.acp.answer_cache import AnswerCache
from local_runtime.acp.catalog import distribution_kind
from local_runtime.acp.config import AcpHarnessConfig
from local_runtime.acp.library import AgentLibrary, AgentSetting
from local_runtime.acp.native import ADAPTERS, NativeAdapter, NativeLocation
from local_runtime.acp.native.locate import find_cli, install_command
from local_runtime.acp.options import (
    SESSION_MODE_OPTION_ID,
    HarnessCommand,
    HarnessOption,
    harness_commands,
    harness_options,
    pending_changes,
)
from local_runtime.acp.tool_bridge import AcpToolBridge
from local_runtime.schemas.common import ComposerPreferences

logger = structlog.get_logger(__name__)


class HarnessDescriptor(BaseModel):
    id: str
    label: str
    kind: Literal["native", "acp"]
    available: bool
    reason: str | None = None
    icon: str | None = None
    # History operations besides appending the agent's session can follow.
    history_modes: list[str] = []


AgentStatus = Literal["ready", "not_installed", "not_found", "unsupported", "disabled"]


class HarnessEntry(BaseModel):
    """One agent as Settings › Agents shows it, enabled or not."""

    id: str
    label: str
    source: Literal["runtime", "registry", "local", "native"]
    agent_id: str | None = None
    version: str | None = None
    description: str | None = None
    icon: str | None = None
    website: str | None = None
    distribution: str | None = None
    enabled: bool
    status: AgentStatus
    reason: str | None = None
    # A native agent whose CLI is missing: its official installer, to type
    # into a terminal (Settings › Agents offers it).
    install_command: str | None = None
    command: str | None = None
    # The CLI the user named for a native agent, in place of the one Cairnly finds.
    command_override: str | None = None
    # The variable naming a native agent's config folder (its sign-in and settings).
    account_env: str | None = None
    args: list[str] = []
    env: dict[str, str] = {}


class AuthVariable(BaseModel):
    name: str
    label: str | None = None
    secret: bool = True
    optional: bool = False


class AuthMethod(BaseModel):
    """One way an agent says it can be signed in (ACP ``authMethods``)."""

    id: str
    name: str
    description: str | None = None
    # ``agent``: the agent signs in itself when asked (``authenticate``);
    # ``terminal``: the user runs ``command`` in a terminal;
    # ``env_var``: the user sets ``vars`` (``link`` says where to get them).
    type: Literal["agent", "terminal", "env_var"] = "agent"
    command: str | None = None
    vars: list[AuthVariable] = []
    link: str | None = None


def shell_command(command: str, args: Sequence[str], env: Mapping[str, str] | None = None) -> str:
    """A command line to type into the user's shell, its path quoted for that shell."""
    env = env or {}
    if os.name == "nt":
        prefix = "".join(f'set "{key}={value}" && ' for key, value in env.items())
        return prefix + subprocess.list2cmdline([command, *args])
    prefix = "".join(f"{key}={shlex.quote(value)} " for key, value in env.items())
    return prefix + shlex.join([command, *args])


def auth_method(raw: dict[str, Any], config: AcpHarnessConfig) -> AuthMethod:
    given = raw.get("type")
    kind: Literal["agent", "terminal", "env_var"] = (
        "terminal" if given == "terminal" else "env_var" if given == "env_var" else "agent"
    )
    return AuthMethod(
        id=str(raw.get("id", "")),
        name=str(raw.get("name", raw.get("id", ""))),
        description=raw.get("description"),
        type=kind,
        # A terminal method runs the agent's own executable with its arguments.
        command=shell_command(config.command, [*raw.get("args", [])], raw.get("env") or {})
        if kind == "terminal"
        else None,
        vars=[AuthVariable.model_validate(item) for item in raw.get("vars") or []],
        link=raw.get("link"),
    )


class SignInPrompt(BaseModel):
    """What the user does to finish a sign-in the agent started: open, then enter."""

    url: str
    code: str | None = None


class UsageLimit(BaseModel):
    """One of the agent's own usage limits, as its account reports it."""

    # "5-hour limit", "Weekly limit".
    name: str
    used_percent: float
    # Unix seconds, when the window resets.
    resets_at: int | None = None


class AgentCheck(BaseModel):
    ready: bool
    needs_sign_in: bool = False
    error: str | None = None
    agent_name: str | None = None
    agent_version: str | None = None
    # Who the agent is signed in as, and on what plan, when it says (Settings
    # shows "Signed in as …", as T3 Code's providers do).
    account: str | None = None
    plan: str | None = None
    auth_methods: list[AuthMethod] = []
    # A sign-in waiting on the user (a device code to enter at ``url``).
    sign_in_prompt: SignInPrompt | None = None
    usage: list[UsageLimit] = []


_SIGN_IN = re.compile(r"auth|log ?in|sign ?in|credential|api key|token", re.IGNORECASE)


# How long a probe's answer stands for a folder: long enough that opening
# chats does not relaunch the agent, short enough to see a new model.
OPTIONS_PROBE_TTL_SECONDS = 600.0
# How long a probe waits for the agent to list its commands.
COMMANDS_WAIT_SECONDS = 1.0

_STATUS_REASONS: dict[str, str] = {
    "not_installed": "Not installed yet: install it in Settings › Agents",
    "not_found": "Agent executable is not installed on this Space",
    "unsupported": "No build of this agent for this computer",
    "disabled": "Turned off in Settings › Agents",
}


class HarnessRegistry:
    """Agents from the runtime's trusted settings and the user's own (Settings › Agents)."""

    def __init__(
        self,
        overrides: dict[str, AcpHarnessConfig] | None = None,
        *,
        data_dir: Path | None = None,
    ) -> None:
        # Cairnly's tools for these agents' sessions; main.py installs the served one.
        self.tool_bridge: AcpToolBridge | None = None
        self.library = AgentLibrary(data_dir / "acp") if data_dir is not None else None
        self._probes: AnswerCache[builtins.list[HarnessOption]] = AnswerCache(
            OPTIONS_PROBE_TTL_SECONDS
        )
        # Commands an agent listed in a probe session, by (agent, folder).
        self._probe_commands: dict[tuple, builtins.list[HarnessCommand]] = {}
        # Agents Cairnly speaks natively, each off until turned on in Settings › Agents.
        self.native: dict[str, NativeAdapter] = {
            adapter.id: adapter(data_dir=data_dir) for adapter in ADAPTERS
        }
        if "cairnly" in (overrides or {}) or set(overrides or {}) & set(self.native):
            raise ValueError("The cairnly and native harness identifiers are reserved")
        # Agents the runtime's trusted settings name (``CAIRNLY_ACP_HARNESSES``).
        # None ships with Cairnly: the registry has them all.
        self._configs = dict(overrides or {})
        for identifier in self._configs:
            ComposerPreferences(harness_id=identifier)

    @staticmethod
    def _executable(config: AcpHarnessConfig) -> str | None:
        return shutil.which(config.command, path=config.process_environment().get("PATH"))

    def _settings(self) -> dict[str, AgentSetting]:
        return self.library.settings() if self.library is not None else {}

    def adapter_for(
        self, identifier: str, setting: AgentSetting | None = None
    ) -> NativeAdapter | None:
        """The native agent an identifier runs: one of Cairnly's, or a copy of one the
        user added (another Claude, say, with its own binary)."""
        adapter = self.native.get(identifier)
        if adapter is not None:
            return adapter
        if setting is None:
            setting = self._settings().get(identifier)
        if setting is not None and setting.source == "native" and setting.agent_id:
            return self.native.get(setting.agent_id)
        return None

    def is_native(self, identifier: str) -> bool:
        return self.adapter_for(identifier) is not None

    @staticmethod
    def _locate(adapter: NativeAdapter, setting: AgentSetting | None) -> NativeLocation:
        """The CLI the user named in Settings › Agents, else the one the agent finds."""
        native = setting if setting is not None and setting.source == "native" else None
        named = native.command if native is not None else None
        if not named:
            location = adapter.locate()
        else:
            binary = find_cli(os.path.expanduser(named))
            if binary is None:
                return NativeLocation(
                    config=None, reason=f"{named} was not found, or cannot be run"
                )
            location = adapter.located_at(binary)
        if native is None or not native.env or location.config is None:
            return location
        # An added account's folder, or a token pasted in Settings.
        env = {**location.config.env, **native.env}
        return replace(location, config=location.config.model_copy(update={"env": env}))

    def _native_entry(
        self, identifier: str, setting: AgentSetting | None
    ) -> tuple[HarnessEntry, AcpHarnessConfig | None]:
        adapter = self.adapter_for(identifier, setting)
        assert adapter is not None
        location = self._locate(adapter, setting)
        enabled = setting.enabled if setting is not None and setting.source == "native" else False
        status: AgentStatus = (
            "disabled" if not enabled else "ready" if location.ready else "not_found"
        )
        entry = HarnessEntry(
            id=identifier,
            label=setting.label if setting and setting.label else adapter.label,
            source="native",
            # A copy names the agent it copies; Cairnly's own agents name none.
            agent_id=adapter.id if identifier != adapter.id else None,
            version=location.version,
            description=adapter.description,
            icon=adapter.icon,
            website=adapter.website,
            enabled=enabled,
            status=status,
            reason=location.reason if status == "not_found" else _STATUS_REASONS.get(status),
            install_command=None if location.ready else install_command(adapter.install_commands),
            command=location.config.command if location.config else None,
            command_override=setting.command if setting and setting.source == "native" else None,
            account_env=adapter.account_env,
            args=list(location.config.args) if location.config else [],
            env=dict(setting.env) if setting and setting.source == "native" else {},
        )
        return entry, location.config if status == "ready" else None

    def _resolve_entry(
        self, identifier: str, setting: AgentSetting | None
    ) -> tuple[HarnessEntry, AcpHarnessConfig | None]:
        """What an agent is, whether it can run, and how it is launched if it can."""
        if self.adapter_for(identifier, setting) is not None:
            return self._native_entry(identifier, setting)
        if setting is None or setting.source == "runtime":
            config = self._configs[identifier]
            executable = self._executable(config)
            enabled = setting.enabled if setting is not None else True
            status: AgentStatus = (
                "disabled" if not enabled else "ready" if executable else "not_found"
            )
            # A runtime-configured agent with a registry id (say ``qoder``) is
            # that agent run another way, so it wears the registry's name, icon
            # and description once the registry is known.
            listed = self.library.catalog.cached_agent(identifier) if self.library else None
            entry = HarnessEntry(
                id=identifier,
                label=setting.label
                if setting and setting.label
                else (listed.name if listed else config.name),
                description=listed.description if listed else None,
                icon=listed.icon if listed else None,
                website=(listed.website or listed.repository) if listed else None,
                source="runtime",
                enabled=enabled,
                status=status,
                reason=_STATUS_REASONS.get(status),
                command=config.command,
                args=list(config.args),
            )
            launch = config.model_copy(update={"command": executable}) if executable else None
            return entry, launch if status == "ready" else None
        if setting.source == "local":
            config = AcpHarnessConfig(
                name=setting.label or identifier,
                command=setting.command or "",
                args=tuple(setting.args),
                env=dict(setting.env),
                inherit_all_env=True,
            )
            executable = self._executable(config)
            status = "disabled" if not setting.enabled else "ready" if executable else "not_found"
            entry = HarnessEntry(
                id=identifier,
                label=setting.label or identifier,
                source="local",
                enabled=setting.enabled,
                status=status,
                reason=_STATUS_REASONS.get(status),
                command=setting.command,
                args=list(setting.args),
                env=dict(setting.env),
            )
            launch = config.model_copy(update={"command": executable}) if executable else None
            return entry, launch if status == "ready" else None
        assert self.library is not None and setting.agent_id is not None
        agent = self.library.catalog.cached_agent(setting.agent_id)
        installed = self.library.installer.installed(agent) if agent is not None else None
        launch = None
        if agent is None or distribution_kind(agent) is None:
            status = "unsupported"
        elif not setting.enabled:
            status = "disabled"
        elif setting.command or installed is not None:
            command = setting.command or (installed.command if installed else "")
            config = AcpHarnessConfig(
                name=setting.label or agent.name,
                command=command,
                args=tuple(installed.args if installed else ()) + tuple(setting.args),
                env={**(installed.env if installed else {}), **setting.env},
                inherit_all_env=True,
            )
            executable = self._executable(config)
            status = "ready" if executable else "not_found"
            launch = config.model_copy(update={"command": executable}) if executable else None
        else:
            status = "not_installed"
        entry = HarnessEntry(
            id=identifier,
            label=setting.label or (agent.name if agent else setting.agent_id),
            source="registry",
            agent_id=setting.agent_id,
            version=agent.version if agent else None,
            description=agent.description if agent else None,
            icon=agent.icon if agent else None,
            website=(agent.website or agent.repository) if agent else None,
            distribution=distribution_kind(agent) if agent else None,
            enabled=setting.enabled,
            status=status,
            reason=_STATUS_REASONS.get(status),
            command=setting.command,
            args=list(setting.args),
            env=dict(setting.env),
        )
        return entry, launch

    def entries(self) -> builtins.list[HarnessEntry]:
        """Every agent Settings › Agents lists: the runtime's first, then the user's."""
        settings = self._settings()
        identifiers = [*self._configs, *self.native]
        identifiers += [
            key
            for key, setting in settings.items()
            if key not in self._configs
            and key not in self.native
            and setting.source != "runtime"
            # A native agent's copy, once it names an agent Cairnly speaks.
            and (setting.source != "native" or setting.agent_id in self.native)
        ]
        return [
            self._resolve_entry(identifier, settings.get(identifier))[0]
            for identifier in identifiers
        ]

    def list(self) -> builtins.list[HarnessDescriptor]:
        """The harnesses the composer offers: Cairnly and every enabled agent."""
        choices = [HarnessDescriptor(id="cairnly", label="Cairnly", kind="native", available=True)]
        for entry in self.entries():
            if not entry.enabled:
                continue
            adapter = self.adapter_for(entry.id)
            choices.append(
                HarnessDescriptor(
                    id=entry.id,
                    label=entry.label,
                    kind="acp",
                    available=entry.status == "ready",
                    reason=entry.reason,
                    icon=entry.icon,
                    history_modes=sorted(adapter.history_modes) if adapter is not None else [],
                )
            )
        return choices

    def resolve(self, identifier: str, *, cwd: Path) -> AcpHarnessConfig:
        settings = self._settings()
        setting = settings.get(identifier)
        if self.adapter_for(identifier, setting) is not None or (
            identifier not in self._configs and (setting is None or setting.source == "runtime")
        ):
            raise ValueError(f"Unknown ACP harness: {identifier}")
        entry, config = self._resolve_entry(identifier, setting)
        if config is None:
            raise ValueError(f"{entry.label}: {entry.reason}")
        update: dict[str, object] = {"cwd": cwd}
        if config.system_prompt_arg is None and (
            entry.agent_id == "qoder" or Path(config.command).stem == "qodercli"
        ):
            update["system_prompt_arg"] = "--append-system-prompt"
        return config.model_copy(update=update)

    def native_config(self, identifier: str, *, cwd: Path) -> AcpHarnessConfig:
        """How to start a native agent that is turned on and found, or why it cannot start."""
        setting = self._settings().get(identifier)
        if self.adapter_for(identifier, setting) is None:
            raise ValueError(f"Unknown native harness: {identifier}")
        entry, config = self._native_entry(identifier, setting)
        if config is None:
            raise ValueError(f"{entry.label}: {entry.reason}")
        return config.model_copy(update={"cwd": cwd})

    def chat_agent_class(self, identifier: str) -> type | None:
        """The chat agent a native harness runs chats with; None for ACP agents."""
        adapter = self.adapter_for(identifier)
        return adapter.chat_agent_class() if adapter is not None else None

    async def probe_options(
        self,
        identifier: str,
        *,
        cwd: Path,
        picks: Mapping[str, str | bool] | None = None,
    ) -> builtins.list[HarnessOption]:
        """The settings a fresh session offers, for a chat that has none yet.

        As T3 Code does, this starts the agent and a throwaway session, reads
        its advertised options and closes it. The chat's picks are applied
        first, because an agent's offer depends on them (Qoder adds an effort
        setting once a reasoning model is chosen). Answers are cached per
        folder and picks.
        """

        setting = self._settings().get(identifier)
        adapter = self.adapter_for(identifier, setting)
        if adapter is not None:
            location = self._locate(adapter, setting)
            if not location.ready:
                raise ValueError(f"{adapter.label}: {location.reason}")
            return await adapter.probe_options(location, cwd=cwd, picks=picks or {})
        key = (identifier, cwd, tuple(sorted((picks or {}).items())))
        return await self._probes.get(key, lambda: self._probe(identifier, cwd, picks or {}))

    async def _probe(
        self, identifier: str, cwd: Path, picks: Mapping[str, str | bool]
    ) -> builtins.list[HarnessOption]:
        """Start the agent and a throwaway session, and read what it offers."""
        from local_runtime.acp.client import AcpClient

        listed = asyncio.Event()
        commands: builtins.list[HarnessCommand] = []

        async def on_update(notice: Any) -> None:
            if getattr(notice.update, "session_update", None) == "available_commands_update":
                commands[:] = harness_commands(notice.update)
                listed.set()

        async with AcpClient(self.resolve(identifier, cwd=cwd), on_update=on_update) as client:
            session = await client.new_session(cwd)
            options = harness_options(session.setup)
            for option, value in pending_changes(options, picks):
                if option.id == SESSION_MODE_OPTION_ID:
                    continue  # a mode changes no other setting
                with contextlib.suppress(Exception):
                    response = await client.set_config_option(session.session_id, option.id, value)
                    modes = [item for item in options if item.id == SESSION_MODE_OPTION_ID]
                    options = harness_options(response) + modes
            # Agents list their commands just after a session opens.
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(listed.wait(), COMMANDS_WAIT_SECONDS)
            await client.close_session(session.session_id)
        self._probe_commands[(identifier, cwd)] = list(commands)
        return options

    async def warm(self, *, cwd: Path) -> None:
        """Ask each native agent that is on and found for its settings, so the
        composer's first look does not wait for the agent to start."""
        settings = self._settings()
        for identifier, setting in settings.items():
            adapter = self.adapter_for(identifier, setting)
            if adapter is None or setting.source != "native" or not setting.enabled:
                continue
            location = self._locate(adapter, setting)
            if not location.ready:
                continue
            try:
                await adapter.probe_options(location, cwd=cwd, picks={})
            except Exception as error:
                # Signed out or broken: Settings and the composer say so when asked.
                logger.info("acp_warm_failed", agent=identifier, error=describe_exception(error))

    async def probe_commands(self, identifier: str, *, cwd: Path) -> builtins.list[HarnessCommand]:
        """The slash commands a fresh session offers, from the options probe."""
        if self.is_native(identifier):
            return []
        if (identifier, cwd) not in self._probe_commands:
            await self.probe_options(identifier, cwd=cwd)
        return self._probe_commands.get((identifier, cwd), [])

    def forget(self, identifier: str) -> None:
        """Drop cached probe answers for an agent whose setup changed."""
        self._probes.forget(lambda key: key[0] == identifier)
        for key in [key for key in self._probe_commands if key[0] == identifier]:
            self._probe_commands.pop(key, None)

    async def check(
        self, identifier: str, *, cwd: Path, sign_in_with: str | None = None
    ) -> AgentCheck:
        """Start the agent and a session, as a chat would: ready, or why not.

        An agent that is not signed in usually fails ``session/new``; its
        advertised sign-in methods are returned so Settings can offer them.
        ``sign_in_with`` first asks the agent to sign in with that method
        (``authenticate``: it opens its own browser flow, say), then checks.
        """
        from acp import RequestError
        from acp.schema import ClientCapabilities

        from local_runtime.acp.client import AcpClient

        setting = self._settings().get(identifier)
        adapter = self.adapter_for(identifier, setting)
        if adapter is not None:
            location = self._locate(adapter, setting)
            return await adapter.check(location, cwd=cwd, sign_in_with=sign_in_with)
        methods: builtins.list[AuthMethod] = []
        name = version = None
        # Terminal sign-in is offered only to clients that can run it.
        capabilities = ClientCapabilities.model_validate({"auth": {"terminal": True}})
        try:
            config = self.resolve(identifier, cwd=cwd)
            async with AcpClient(config, client_capabilities=capabilities) as client:
                info = client.initialize_result
                if info.agent_info is not None:
                    name, version = (
                        info.agent_info.title or info.agent_info.name,
                        info.agent_info.version,
                    )
                methods = [
                    auth_method(
                        method.model_dump(mode="json", by_alias=True, exclude_none=True), config
                    )
                    for method in info.auth_methods or []
                ]
                if sign_in_with is not None:
                    await client.authenticate(sign_in_with)
                session = await client.new_session(cwd)
                await client.close_session(session.session_id)
        except Exception as error:
            message = describe_exception(error)
            needs_sign_in = bool(methods) and (
                (isinstance(error, RequestError) and error.code == -32000)
                or bool(_SIGN_IN.search(message))
            )
            return AgentCheck(
                ready=False,
                needs_sign_in=needs_sign_in,
                error=message,
                agent_name=name,
                agent_version=version,
                auth_methods=methods,
            )
        return AgentCheck(ready=True, agent_name=name, agent_version=version, auth_methods=methods)
