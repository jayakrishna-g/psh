"""Shared pydantic-settings base for Cairnly services.

Consumers subclass this for service-local config so repo-root ``infra.env`` is
the local-dev source of shared infrastructure/auth settings, while service
classes still own their domain-specific fields.
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from pydantic import AliasChoices, Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

_REPO_ROOT = Path(__file__).resolve().parents[3]


class CairnlyBaseSettings(BaseSettings):
    """Base settings shape shared by Cairnly services."""

    model_config = SettingsConfigDict(
        env_file=(_REPO_ROOT / "infra.env",),
        env_file_encoding="utf-8",
        case_sensitive=False,
        extra="ignore",
        populate_by_name=True,
        validate_by_name=True,
        validate_by_alias=True,
    )

    service_name: str = Field(default="")
    environment: str = Field(default="development")
    debug: bool = Field(default=False)
    log_level: str = Field(default="INFO")
    registry_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("registry_url", "REGISTRY_URL"),
    )

    mesh_enabled: bool = Field(default=False)
    cairnly_mesh_secret: str = Field(
        default="",
        validation_alias=AliasChoices("cairnly_mesh_secret", "CAIRNLY_MESH_SECRET"),
    )
    # Supabase project that owns sign-in and sessions. The anon key is public;
    # the service-role key is a server secret and must never reach a browser.
    supabase_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("supabase_url", "SUPABASE_URL"),
    )
    supabase_anon_key: str | None = Field(
        default=None,
        validation_alias=AliasChoices("supabase_anon_key", "SUPABASE_ANON_KEY"),
    )
    supabase_service_role_key: str | None = Field(
        default=None,
        validation_alias=AliasChoices("supabase_service_role_key", "SUPABASE_SERVICE_ROLE_KEY"),
    )

    @model_validator(mode="before")
    @classmethod
    def filter_k8s_env_vars(cls, data: Any) -> Any:
        """Ignore Kubernetes auto-injected TCP URL port env vars."""

        if not isinstance(data, dict):
            return data
        for key in list(data.keys()):
            if key.lower().endswith("_port"):
                value = data.get(key)
                if isinstance(value, str) and value.startswith("tcp://"):
                    data.pop(key, None)
        for key, value in os.environ.items():
            if key.upper().endswith("_PORT") and value.startswith("tcp://"):
                data.pop(key.lower(), None)
        return data


__all__ = ["CairnlyBaseSettings"]
