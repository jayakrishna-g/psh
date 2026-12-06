"""The ``[plugins]`` table of ``<data dir>/config.toml``.

Only the user's own file is read. A project's ``.cairnly/config.toml`` is not:
naming a capability runs code, and a checked-out repository must not be able to
do that by being opened.
"""

from __future__ import annotations

import json
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, ValidationError

CONFIG_FILE = "config.toml"


class PluginConfigError(Exception):
    """``config.toml`` cannot be used as it is."""


class CapabilityEntry(BaseModel):
    """One capability: ``"module:Class"`` or a serialization name."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    spec: str = Field(min_length=1)
    options: dict[str, Any] = Field(default_factory=dict)

    def key(self) -> str:
        return json.dumps([self.spec, self.options], sort_keys=True, default=str)


class _PluginsTable(BaseModel):
    model_config = ConfigDict(extra="forbid")

    capabilities: list[str | CapabilityEntry] = Field(default_factory=list)
    disabled: list[str] = Field(default_factory=list)
    settings: dict[str, dict[str, Any]] = Field(default_factory=dict)


@dataclass(frozen=True)
class PluginConfig:
    capabilities: tuple[CapabilityEntry, ...] = ()
    disabled: frozenset[str] = frozenset()
    settings: dict[str, dict[str, Any]] = field(default_factory=dict)


def describe_error(exc: BaseException) -> str:
    """An error in words, without the rejected values (they can be API keys)."""
    if isinstance(exc, ValidationError):
        return "; ".join(
            f"{'.'.join(str(part) for part in error['loc']) or 'value'}: {error['msg']}"
            for error in exc.errors(include_input=False, include_url=False, include_context=False)
        )
    return f"{type(exc).__name__}: {exc}"


def load_plugin_config(data_dir: Path) -> PluginConfig:
    """Read the file; a missing one is an empty config."""
    try:
        document = tomllib.loads((data_dir / CONFIG_FILE).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return PluginConfig()
    except (OSError, UnicodeDecodeError, tomllib.TOMLDecodeError) as exc:
        raise PluginConfigError(f"{CONFIG_FILE} could not be read: {exc}") from None
    try:
        table = _PluginsTable.model_validate(document.get("plugins", {}))
    except ValidationError as exc:
        raise PluginConfigError(f"{CONFIG_FILE} [plugins]: {describe_error(exc)}") from None
    entries: dict[str, CapabilityEntry] = {}
    for item in table.capabilities:
        entry = CapabilityEntry(spec=item) if isinstance(item, str) else item
        entries.setdefault(entry.key(), entry)
    return PluginConfig(tuple(entries.values()), frozenset(table.disabled), table.settings)
