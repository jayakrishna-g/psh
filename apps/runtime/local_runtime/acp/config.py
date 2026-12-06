"""Executable configuration shared by all ACP harnesses."""

from __future__ import annotations

import os
from pathlib import Path

from acp.transports import default_environment
from pydantic import BaseModel, ConfigDict, Field

# Proxy and certificate settings an agent needs to reach its service.
NETWORK_ENVIRONMENT = (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "NODE_EXTRA_CA_CERTS",
)


class AcpHarnessConfig(BaseModel):
    """A trusted, explicitly configured executable; construction performs no I/O."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    name: str = Field(min_length=1)
    command: str = Field(min_length=1)
    args: tuple[str, ...] = ()
    cwd: Path | None = None
    env: dict[str, str] = Field(default_factory=dict, repr=False)
    inherit_env: tuple[str, ...] = ()
    # The user's whole environment, for an agent they chose to run themselves
    # (a registry or local agent reads its own API keys, as from their shell).
    inherit_all_env: bool = False
    # The flag that appends text to the agent's own system prompt, for agents
    # that take one (Qoder's ``--append-system-prompt``); Cairnly's guidance then
    # travels there instead of in the first prompt of a session.
    system_prompt_arg: str | None = None
    request_timeout: float = Field(default=20, gt=0, allow_inf_nan=False)
    cancel_timeout: float = Field(default=5, gt=0, allow_inf_nan=False)
    shutdown_timeout: float = Field(default=2, gt=0, allow_inf_nan=False)

    @property
    def answer_key(self) -> tuple[str, tuple[tuple[str, str], ...]]:
        """What an answer from this agent depends on: two accounts of one binary differ."""
        return self.command, tuple(sorted(self.env.items()))

    def process_environment(self) -> dict[str, str]:
        """Inherit basic OS settings and explicitly selected credentials/networking."""
        values = dict(os.environ) if self.inherit_all_env else default_environment()
        for key in self.inherit_env:
            if key in os.environ:
                values[key] = os.environ[key]
        values.update(self.env)
        return values
