from __future__ import annotations

import json

import pytest
from cryptography.fernet import Fernet
from local_runtime.mr_hub.gitlab_pat_store import (
    GitlabPatStore,
    normalize_gitlab_url,
)


def test_save_get_clear_roundtrip(tmp_path, monkeypatch: pytest.MonkeyPatch) -> None:
    store = GitlabPatStore(root=tmp_path / "secrets")

    async def _fake_validate(token: str, *, gitlab_url: str, timeout: float = 10.0):
        assert token == "test-pat-test-token-value"
        return {
            "valid": True,
            "username": "alice",
            "email": "alice@example.com",
            "scopes": ["api", "read_user"],
        }

    monkeypatch.setattr(
        "local_runtime.mr_hub.gitlab_pat_store.validate_gitlab_token",
        _fake_validate,
    )

    import asyncio

    payload = asyncio.run(
        store.save_token(
            "test-pat-test-token-value",
            gitlab_url="https://gitlab.team.example/",
        )
    )
    assert payload["connected"] is True
    assert payload["username"] == "alice"
    assert payload["storage"] == "local"
    assert store.get_token() == "test-pat-test-token-value"
    assert store.get_gitlab_url() == "https://gitlab.team.example"

    blob = json.loads((tmp_path / "secrets" / "gitlab-pat.json").read_text())
    assert blob["token"] != "test-pat-test-token-value"
    Fernet((tmp_path / "secrets" / "gitlab-pat.key").read_bytes().strip()).decrypt(
        blob["token"].encode()
    )

    assert store.clear() == {"connected": False, "storage": "local"}
    assert store.get_token() is None
    assert store.status()["connected"] is False
    assert store.get_gitlab_url() == "https://gitlab.team.example"


def test_status_without_token(tmp_path) -> None:
    store = GitlabPatStore(root=tmp_path / "secrets")
    assert store.status() == {"connected": False, "storage": "local"}


def test_set_gitlab_url_revalidates_an_existing_token(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = GitlabPatStore(root=tmp_path / "secrets")
    validated_urls: list[str] = []

    async def _fake_validate(token: str, *, gitlab_url: str, timeout: float = 10.0):
        validated_urls.append(gitlab_url)
        return {
            "valid": True,
            "username": "alice",
            "email": "alice@example.com",
            "scopes": ["api", "read_user"],
        }

    monkeypatch.setattr(
        "local_runtime.mr_hub.gitlab_pat_store.validate_gitlab_token",
        _fake_validate,
    )

    import asyncio

    asyncio.run(
        store.save_token(
            "test-pat-test-token-value",
            gitlab_url="https://gitlab.first.example",
        )
    )
    result = asyncio.run(store.set_gitlab_url("gitlab.second.example"))

    assert validated_urls == [
        "https://gitlab.first.example",
        "https://gitlab.second.example",
    ]
    assert result["gitlab_url"] == "https://gitlab.second.example"
    assert result["connected"] is True
    assert store.get_gitlab_url() == "https://gitlab.second.example"


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("gitlab.example", "https://gitlab.example"),
        ("https://GITLAB.EXAMPLE/", "https://gitlab.example"),
        ("http://gitlab.example:8080", "http://gitlab.example:8080"),
        ("https://gitlab.example:443", "https://gitlab.example"),
        ("https://gitlab.example/team/", "https://gitlab.example/team"),
    ],
)
def test_normalize_gitlab_url(value: str, expected: str) -> None:
    assert normalize_gitlab_url(value) == expected


@pytest.mark.parametrize(
    "value",
    [
        "file:///tmp/gitlab",
        "https://user:secret@gitlab.example",
        "https://gitlab.example?token=secret",
        "https://gitlab.example/#section",
        "",
    ],
)
def test_normalize_gitlab_url_rejects_unsafe_values(value: str) -> None:
    with pytest.raises(ValueError):
        normalize_gitlab_url(value)
