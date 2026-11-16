"""Results of shell commands, owned by the Runtime.

Field names and order match the upstream ``pydantic-ai-backend`` types they
replaced. Only the Runtime's own shell tools consume them.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass
class ExecuteResponse:
    """A foreground command's result, or its handoff to a background shell."""

    output: str
    exit_code: int | None = None
    truncated: bool = False
    #: Set when the command continues as a background shell.
    shell_id: str | None = None


@dataclass
class BackgroundHandle:
    """A background shell that has just started."""

    shell_id: str
    pid: int
    command: str


@dataclass
class BackgroundOutput:
    """One page of a background shell's output since the previous read."""

    shell_id: str
    stdout: str
    stderr: str
    running: bool
    exit_code: int | None = None


@dataclass
class BackgroundProcessInfo:
    """A background shell's identity and status, for listing."""

    shell_id: str
    command: str
    pid: int
    running: bool
    exit_code: int | None = None
