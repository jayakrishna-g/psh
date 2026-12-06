"""Settings helpers for desktop CI registry scripts."""

from __future__ import annotations

import os
import sys
from collections.abc import MutableMapping
from pathlib import Path
from typing import Any

from pydantic import AliasChoices, Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_REPO_ROOT = Path(__file__).resolve().parents[2]
_SDK_ROOT = _REPO_ROOT / "packages" / "cairnly-sdk"
if str(_SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(_SDK_ROOT))


def repo_root() -> Path:
    return _REPO_ROOT


def settings_env_files() -> tuple[Path, ...]:
    explicit = os.environ.get("CAIRNLY_INFRA_ENV")
    candidates = [
        Path(explicit).expanduser().resolve() if explicit else None,
        repo_root() / "infra.env",
    ]
    return tuple(path for path in candidates if path is not None)


def first_string(*values: object) -> str:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def is_truthy(value: object) -> bool:
    return value is True or str(value or "").strip().lower() in {"1", "true", "yes", "y"}


class DesktopCiRegistrySettings(BaseSettings):
    """Settings for CI build registry calls.

    The CI script calls Marketplace's DB-backed CI build helpers directly, so
    it only owns CI-local metadata. Marketplace is a hosted service that lives
    outside this repository: install its package into the Python environment
    that runs these scripts. Its own settings load MongoDB configuration.
    """

    model_config = SettingsConfigDict(
        env_file=settings_env_files(),
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
        populate_by_name=True,
        validate_by_name=True,
        validate_by_alias=True,
    )

    service_name: str = Field(default="")
    desktop_ci_actor_email: str = Field(
        default="",
        validation_alias=AliasChoices(
            "CAIRNLY_DESKTOP_CI_ACTOR_EMAIL",
            "CAIRNLY_CI_DESKTOP_ACTOR_EMAIL",
            "GITLAB_USER_EMAIL",
            "CI_COMMIT_AUTHOR_EMAIL",
            "HARNESS_TRIGGERED_BY_EMAIL",
            "BUILD_TRIGGERED_BY_EMAIL",
        ),
    )

    @model_validator(mode="before")
    @classmethod
    def filter_k8s_env_vars(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        for key in list(data.keys()):
            value = data.get(key)
            if key.lower().endswith("_port") and isinstance(value, str) and value.startswith("tcp://"):
                data.pop(key, None)
        for key, value in os.environ.items():
            if key.upper().endswith("_PORT") and value.startswith("tcp://"):
                data.pop(key.lower(), None)
        return data

    @property
    def actor_email(self) -> str:
        return self.desktop_ci_actor_email or "desktop-ci@system"


def registry_settings(env: MutableMapping[str, str] | None = None) -> DesktopCiRegistrySettings:
    if env is None or env is os.environ:
        return DesktopCiRegistrySettings()
    return DesktopCiRegistrySettings(_env_file=None, **dict(env))
