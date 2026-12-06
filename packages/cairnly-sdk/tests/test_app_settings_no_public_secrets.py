"""CairnlyBaseSettings must stay free of public-secret consumption."""

from __future__ import annotations

from typing import ClassVar

from pydantic_settings import SettingsConfigDict

from cairnly_sdk.app import CairnlyBaseSettings


def test_base_settings_exposes_no_public_secret_hooks() -> None:
    for name in (
        "PUBLIC_SECRETS_CONSUMER",
        "PUBLIC_SECRETS_SKIP_IF_ALL_PRESENT",
        "public_secrets_url",
        "public_secrets_key",
        "_public_secrets_fetch_json",
        "_on_public_secrets_error",
        "settings_customise_sources",
    ):
        assert name not in CairnlyBaseSettings.__dict__


def test_public_secret_pointer_env_is_ignored(monkeypatch) -> None:
    monkeypatch.setenv("CAIRNLY_PUBLIC_SECRETS_URL", "https://public.example.test/secrets.json")
    monkeypatch.setenv("CAIRNLY_PUBLIC_SECRETS_KEY", "not-used")
    monkeypatch.setenv("CAIRNLY_PUBLIC_SECRETS_KEY_ENCODING", "hex")

    class Settings(CairnlyBaseSettings):
        model_config = SettingsConfigDict(env_file=None)
        PUBLIC_SECRETS_CONSUMER: ClassVar[bool] = True
        oss_bucket: str | None = None

        @classmethod
        def _public_secrets_fetch_json(cls):
            raise AssertionError("CairnlyBaseSettings must not fetch public secrets")

    settings = Settings()

    assert settings.oss_bucket is None
    assert not hasattr(settings, "public_secrets_url")
    assert not hasattr(settings, "public_secrets_key")
    assert not hasattr(settings, "public_secrets_key_encoding")
