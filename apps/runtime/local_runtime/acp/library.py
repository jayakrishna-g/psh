"""The ACP agents a user has set up on this runtime, from the registry or their own.

Settings › Agents writes here: each entry is an agent from the official
registry (launched from what :mod:`~local_runtime.acp.installer` installed)
or a local command the user runs themselves, with any arguments and
environment it needs, and whether it is offered in the composer. Entries are
stored in ``<data>/acp/agents.json`` on the machine that runs the agents,
which for an SSH Space is that host, not the desktop.
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field, ValidationError, model_validator

from local_runtime.acp.catalog import AcpRegistryCatalog
from local_runtime.acp.installer import AgentInstaller

# Composer preferences carry the id, so it follows their pattern.
AGENT_ID_PATTERN = r"^[a-z][a-z0-9_-]{0,63}$"


class AgentSetting(BaseModel):
    """One configured agent. Commands come only from here, never from a chat."""

    # ``runtime`` and ``native`` only record the switch and label of an agent
    # the runtime's trusted settings define, or one Cairnly speaks natively.
    source: Literal["runtime", "registry", "local", "native"]
    # The registry agent (for ``registry``); its id is usually the entry's id.
    agent_id: str | None = None
    label: str | None = Field(default=None, max_length=80)
    # A local agent's executable; for a registry or native agent, an override
    # of the one Cairnly would use (a registry agent's arguments and environment
    # still apply).
    command: str | None = Field(default=None, max_length=1024)
    args: list[str] = Field(default_factory=list, max_length=64)
    env: dict[str, str] = Field(default_factory=dict, max_length=64)
    enabled: bool = True

    @model_validator(mode="after")
    def _complete(self) -> AgentSetting:
        if self.source == "registry" and not self.agent_id:
            raise ValueError("A registry agent needs its registry id")
        if self.source == "local" and not (self.command or "").strip():
            raise ValueError("A local agent needs a command")
        return self


class AgentLibrary:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.file = root / "agents.json"
        self.catalog = AcpRegistryCatalog(root / "registry")
        self.installer = AgentInstaller(root / "agents")
        self._lock = threading.Lock()

    def account_dir(self, identifier: str) -> Path:
        """The folder of settings and sign-in that keeps an added account apart."""
        return self.root / "accounts" / identifier

    def settings(self) -> dict[str, AgentSetting]:
        with self._lock:
            try:
                raw = json.loads(self.file.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return {}
        agents = {}
        for identifier, value in (raw.get("agents") or {}).items() if isinstance(raw, dict) else ():
            try:
                agents[identifier] = AgentSetting.model_validate(value)
            except ValidationError:
                continue
        return agents

    def put(self, identifier: str, setting: AgentSetting) -> None:
        agents = self.settings()
        agents[identifier] = setting
        self._write(agents)

    def remove(self, identifier: str) -> bool:
        agents = self.settings()
        removed = agents.pop(identifier, None) is not None
        self._write(agents)
        return removed

    def _write(self, agents: dict[str, AgentSetting]) -> None:
        payload = {"agents": {key: value.model_dump() for key, value in agents.items()}}
        with self._lock:
            self.root.mkdir(parents=True, exist_ok=True)
            partial = self.file.with_suffix(".json.partial")
            partial.write_text(json.dumps(payload, indent=2), encoding="utf-8")
            # The environment may hold keys: readable by this user only.
            os.chmod(partial, 0o600)
            os.replace(partial, self.file)
