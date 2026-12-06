"""What a native adapter provides, so the harness registry can offer it.

A native adapter is an external agent Cairnly speaks in the agent's own protocol
instead of ACP (Codex's app-server, say). Each one lives in its own package
under :mod:`local_runtime.acp.native` and implements :class:`NativeAdapter`:

- where the agent is installed (:meth:`~NativeAdapter.locate`), so Settings ›
  Agents can show it ready or say why not;
- the chat agent class that runs a chat on it (an
  :class:`~local_runtime.acp.external.ExternalChatAgent`);
- the settings a fresh session offers (:meth:`~NativeAdapter.probe_options`),
  and a readiness check for Settings (:meth:`~NativeAdapter.check`).

Adding one is a new package with an adapter, registered in
:data:`local_runtime.acp.native.ADAPTERS`; the registry, router, factory
and composer need no change.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, ClassVar

if TYPE_CHECKING:
    from local_runtime.acp.config import AcpHarnessConfig
    from local_runtime.acp.external import ExternalChatAgent
    from local_runtime.acp.options import HarnessOption
    from local_runtime.acp.registry import AgentCheck


@dataclass(frozen=True)
class NativeLocation:
    """Where an adapter found its agent, or why it did not."""

    config: AcpHarnessConfig | None
    version: str | None = None
    reason: str | None = None
    # Extra facts for Settings (what was found where).
    details: Mapping[str, str] = field(default_factory=dict)

    @property
    def ready(self) -> bool:
        return self.config is not None


class NativeAdapter:
    """One agent Cairnly speaks natively. Subclasses fill in the class attributes."""

    # The harness id chats store (``composer_preferences.harness_id``).
    id: ClassVar[str]
    label: ClassVar[str]
    description: ClassVar[str] = ""
    icon: ClassVar[str | None] = None
    website: ClassVar[str | None] = None
    # What its chats can do with history (``edit``, ``regenerate``, ``compact``),
    # as its chat agent class says: declared here so listing the harnesses does
    # not import that class (seconds, on the event loop, the first time).
    history_modes: ClassVar[tuple[str, ...]] = ()
    # How the user installs its CLI, per platform (``posix``, ``win32``): the
    # agent's own official installer, typed into a terminal from Settings.
    install_commands: ClassVar[Mapping[str, str]] = {}
    # The variable that points the CLI at another folder of settings and sign-in:
    # how a second account of the agent stays apart from the first.
    account_env: ClassVar[str | None] = None
    # Its mode for each way of accepting a plan (``edit``, ``auto``, ``dangerous-edit``).
    accept_modes: ClassVar[Mapping[str, str]] = {}

    def __init__(self, *, data_dir: Path | None) -> None:
        # The runtime's data folder, where Settings › Agents installs agents.
        self.data_dir = data_dir

    def locate(self) -> NativeLocation:
        raise NotImplementedError

    def located_at(self, binary: Path) -> NativeLocation:
        """The agent run from a CLI the user named in Settings › Agents."""
        raise NotImplementedError

    def login_env(self, config: AcpHarnessConfig) -> dict[str, str]:
        """What a typed sign-in command needs to reach this account's folder."""
        name = self.account_env
        return {name: config.env[name]} if name and name in config.env else {}

    def chat_agent_class(self) -> type[ExternalChatAgent]:
        raise NotImplementedError

    async def probe_options(
        self, location: NativeLocation, *, cwd: Path, picks: Mapping[str, str | bool]
    ) -> list[HarnessOption]:
        raise NotImplementedError

    async def check(
        self, location: NativeLocation, *, cwd: Path, sign_in_with: str | None = None
    ) -> AgentCheck:
        """Ready, or why not; ``sign_in_with`` first starts that sign-in method."""
        raise NotImplementedError
