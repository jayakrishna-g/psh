"""Credentials staged offline must be read by the next real Runtime app."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from local_runtime.cli.commands import app as cli_app
from local_runtime.main import create_runtime_app
from local_runtime.settings import RuntimeSettings
from typer.testing import CliRunner

from tests.supabase_fake import SUPABASE_ANON_KEY, SUPABASE_URL


@pytest.mark.parametrize("previous_token", [None, "expired-session"], ids=["new-scope", "existing-scope"])
def test_offline_staging_authenticates_next_runtime(tmp_path, monkeypatch, fake_supabase, previous_token):
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("CAIRNLY_RUNTIME_HOME", str(tmp_path / "runtime"))
    monkeypatch.setenv("CAIRNLY_LOG_DIR", str(tmp_path / "logs"))
    monkeypatch.setenv("DEV_MODE", "true")
    for name in ("API_GATEWAY", "REGISTRY", "INTERNET_PROBE"):
        monkeypatch.setenv(f"RUNTIME_{name}_URL", "http://127.0.0.1:1")
    monkeypatch.setenv("RUNTIME_SUPABASE_URL", SUPABASE_URL)
    monkeypatch.setenv("RUNTIME_SUPABASE_ANON_KEY", SUPABASE_ANON_KEY)
    settings = RuntimeSettings(scope_user_id="staged-user")
    assert settings.resolved_data_dir.resolve().is_relative_to(tmp_path.resolve())
    runner = CliRunner()
    if previous_token:
        prior = runner.invoke(cli_app, ["stage-auth", "--user-id", "staged-user", "--json"], input=previous_token)
        assert prior.exit_code == 0, prior.output

    fake_supabase.sign_in("staged-user", access_token="new-staged-session")
    result = runner.invoke(cli_app, ["stage-auth", "--user-id", "staged-user", "--json"], input="new-staged-session")
    assert result.exit_code == 0, result.output
    assert "new-staged-session" not in result.output
    with TestClient(create_runtime_app(settings, auth_token="transport")) as client:
        assert client.get("/ready").status_code == 200
        response = client.get("/api/auth/whoami?force=true", headers={"Authorization": "Bearer transport"})
        assert response.status_code == 200, response.text
        assert response.json()["id"] == "staged-user"
    # Staged payloads carry no refresh token: only the desktop runtime refreshes.
    assert fake_supabase.refreshes() == []
    validated = fake_supabase.calls("GET", "/auth/v1/user")
    assert [r.headers["authorization"] for r in validated] == ["Bearer new-staged-session"]
