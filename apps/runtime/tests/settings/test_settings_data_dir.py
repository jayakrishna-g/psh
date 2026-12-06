"""``~/.psh`` data-dir resolution + legacy migration."""

from __future__ import annotations

import importlib
import json
import sys
from pathlib import Path

import pytest


def _fresh_settings_module():
    """Import a fresh copy of ``local_runtime.settings`` so module-level
    state (the migration-once set, the variant cache) doesn't leak between
    tests."""
    if "local_runtime.settings" in sys.modules:
        del sys.modules["local_runtime.settings"]
    return importlib.import_module("local_runtime.settings")


def _clear_runtime_service_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (
        "RUNTIME_API_GATEWAY_URL",
        "RUNTIME_REGISTRY_URL",
        "RUNTIME_SUPABASE_URL",
        "RUNTIME_SUPABASE_ANON_KEY",
        "RUNTIME_WEB_CLIENT_BFF_URL",
        "WEB_CLIENT_BFF_URL",
        "API_GATEWAY_URL",
        "REGISTRY_URL",
        "SUPABASE_URL",
        "SUPABASE_ANON_KEY",
        "PSH_MESH_SECRET",
    ):
        monkeypatch.delenv(name, raising=False)


def test_data_dir_uses_dot_psh_under_home(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    monkeypatch.delenv("PSH_DATA_DIR", raising=False)
    monkeypatch.delenv("PSH_HOME", raising=False)

    settings = _fresh_settings_module()
    resolved = settings.data_dir()
    # Variant suffix may be "psh" or "psh-dev" depending on how variant was
    # detected; either way the path is a dotfile under home.
    assert resolved.parent == fake_home
    assert resolved.name.startswith(".psh")


def _home_with_old_data(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, *names: str) -> tuple[Path, object]:
    """A home folder holding data saved under the app's earlier names."""
    fake_home = tmp_path / "home"
    fake_home.mkdir(exist_ok=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    monkeypatch.delenv("PSH_DATA_DIR", raising=False)
    monkeypatch.delenv("PSH_HOME", raising=False)
    settings = _fresh_settings_module()
    for name in names:
        old = fake_home / settings.psh_home().name.replace("psh", name)
        (old / "user-1").mkdir(parents=True)
        (old / f"{name}.db").write_text(f"{name} root db")
        (old / f"{name}.db-wal").write_text("wal")
        (old / "user-1" / f"{name}.db").write_text(f"{name} scoped db")
        (old / "config.toml").write_text(f"[{name}]")
    return fake_home, settings


def _home_with_zod_data(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> tuple[Path, object]:
    return _home_with_old_data(monkeypatch, tmp_path, "zod")


def test_a_zod_data_folder_moves_to_psh(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    fake_home, settings = _home_with_zod_data(monkeypatch, tmp_path)

    new = settings.data_dir()

    assert (new / "psh.db").read_text() == "zod root db"
    assert (new / "psh.db-wal").read_text() == "wal"
    assert (new / "user-1" / "psh.db").read_text() == "zod scoped db"
    assert (new / "config.toml").read_text() == "[zod]"
    assert [p.name for p in fake_home.iterdir()] == [new.name]


def test_the_move_keeps_what_the_new_folder_already_has(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    fake_home, settings = _home_with_zod_data(monkeypatch, tmp_path)
    new = settings.psh_home()
    (new / "ssh-cm").mkdir(parents=True)  # the desktop got there first
    (new / "config.toml").write_text("[plugins]\ndisabled = []")

    settings.data_dir()

    assert (new / "psh.db").read_text() == "zod root db"
    assert (new / "config.toml").read_text() == "[plugins]\ndisabled = []"
    assert (new / "ssh-cm").is_dir()


def test_a_psh_database_stops_the_move(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    fake_home, settings = _home_with_zod_data(monkeypatch, tmp_path)
    new = settings.psh_home()
    new.mkdir()
    (new / "psh.db").write_text("already psh")

    settings.data_dir()

    assert (new / "psh.db").read_text() == "already psh"
    old = fake_home / new.name.replace("psh", "zod")
    assert (old / "zod.db").read_text() == "zod root db"


def test_a_cairnly_data_folder_moves_to_psh_ahead_of_an_older_zod_one(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # The app was briefly Cairnly; that folder is newer than any Zod one.
    fake_home, settings = _home_with_old_data(monkeypatch, tmp_path, "cairnly", "zod")

    new = settings.data_dir()

    assert (new / "psh.db").read_text() == "cairnly root db"
    assert (new / "user-1" / "psh.db").read_text() == "cairnly scoped db"
    assert (new / "config.toml").read_text() == "[cairnly]"
    assert not (fake_home / new.name.replace("psh", "cairnly")).exists()
    zod = fake_home / new.name.replace("psh", "zod")
    assert (zod / "zod.db").read_text() == "zod root db", "older data is left alone, not mixed in"


def test_psh_data_dir_env_overrides(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    override = tmp_path / "data"
    monkeypatch.setenv("PSH_DATA_DIR", str(override))

    settings = _fresh_settings_module()
    assert settings.data_dir() == override


def test_psh_data_dir_env_override_is_not_cached(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    first = tmp_path / "first-data"
    second = tmp_path / "second-data"
    monkeypatch.setenv("PSH_DATA_DIR", str(first))

    settings = _fresh_settings_module()
    assert settings.data_dir() == first

    monkeypatch.setenv("PSH_DATA_DIR", str(second))
    assert settings.data_dir() == second


def _beta_variant_payload() -> dict[str, str]:
    return {
        "variant": "beta",
        "appName": "pshBeta",
        "appId": "com.psh.beta",
        "dataDir": "psh-beta",
        "runtimeCommand": "psh-local-runtime-beta",
        "cliCommand": "psh-beta",
        "cliPackageName": "psh-cli-beta",
        "electronUpdateChannel": "beta",
    }


def test_beta_variant_uses_isolated_runtime_and_data_dirs(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """Selecting beta via ``PSH_VARIANT_FILE`` isolates the runtime + data
    dirs from stable (``~/.psh-beta`` / ``~/.psh-beta/runtime``).

    Tests use the explicit ``PSH_VARIANT_FILE`` path rather than the
    ``PSH_VARIANT`` env-name fallback because the env-name fallback runs
    AFTER the bundled-variant.json lookup — a stale generated variant.json
    in the source tree would otherwise shadow the test's intent.
    """
    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    beta_file = tmp_path / "variant.beta.json"
    beta_file.write_text(json.dumps(_beta_variant_payload()))
    monkeypatch.setenv("PSH_VARIANT_FILE", str(beta_file))
    monkeypatch.delenv("PSH_VARIANT", raising=False)
    monkeypatch.delenv("PSH_HOME", raising=False)
    monkeypatch.delenv("PSH_DATA_DIR", raising=False)
    monkeypatch.delenv("PSH_RUNTIME_HOME", raising=False)
    monkeypatch.delenv("PSH_LOG_DIR", raising=False)

    settings = _fresh_settings_module()

    assert settings.VARIANT["variant"] == "beta"
    assert settings.VARIANT["runtimeCommand"] == "psh-local-runtime-beta"
    assert settings.VARIANT.get("cliPackageName") == "psh-cli-beta"
    assert settings.data_dir() == fake_home / ".psh-beta"
    assert settings._runtime_install_root() == fake_home / ".psh-beta" / "runtime"


def test_runtime_instance_dir_is_flat_by_client_platform_version_profile_and_scope(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    runtime_home = tmp_path / "runtime-home"
    monkeypatch.setenv("PSH_RUNTIME_HOME", str(runtime_home))
    monkeypatch.setenv("PSH_RUNTIME_VERSION", "1.2.3")
    monkeypatch.setenv("PSH_RUNTIME_INSTANCE", "desktop")
    monkeypatch.setenv("PSH_RUNTIME_PLATFORM_KEY", "darwin-arm64")

    settings = _fresh_settings_module()
    instance_id = settings.runtime_instance_log_id()
    scoped_instance_id = settings.runtime_instance_log_id("user@example.com")

    assert settings.runtime_instance_dir() == runtime_home / "instances" / instance_id
    assert settings.runtime_instance_dir("user@example.com") == runtime_home / "instances" / scoped_instance_id
    assert scoped_instance_id != instance_id


def test_runtime_lock_and_log_use_runtime_instance_dir(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    data_dir = tmp_path / "data"
    runtime_home = tmp_path / "runtime-home"
    log_root = tmp_path / "logs"
    monkeypatch.setenv("PSH_DATA_DIR", str(data_dir))
    monkeypatch.setenv("PSH_RUNTIME_HOME", str(runtime_home))
    monkeypatch.setenv("PSH_LOG_DIR", str(log_root))
    # The derived default is under test, not an inherited (e.g. per-worker) override.
    monkeypatch.delenv("PSH_RUNTIME_LOG_DIR", raising=False)
    monkeypatch.setenv("PSH_RUNTIME_VERSION", "1.2.3")
    monkeypatch.setenv("PSH_RUNTIME_INSTANCE", "desktop")
    monkeypatch.setenv("PSH_RUNTIME_PLATFORM_KEY", "darwin-arm64")

    settings = _fresh_settings_module()
    runtime_settings = settings.RuntimeSettings(scope_user_id="user@example.com")

    instance_dir = runtime_home / "instances" / settings.runtime_instance_log_id("user@example.com")
    logs_dir = log_root / "runtime" / settings.runtime_instance_log_id("user@example.com")
    assert runtime_settings.db_path == data_dir / "user@example.com" / "psh.db"
    assert runtime_settings.lock_path == instance_dir / "runtime.lock"
    assert runtime_settings.runtime_logs_dir == logs_dir
    assert runtime_settings.runtime_log_path == logs_dir / "runtime.log"


def test_psh_variant_file_overrides_bundled_variant_json(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """``PSH_VARIANT_FILE`` must win over a bundled ``variant.json`` next
    to the package — a leftover from a previous ``release-cli generate``
    run cannot silently shadow an explicit file selection.

    This is the load-bearing assertion for tests: anyone selecting a
    non-prod variant should pass ``PSH_VARIANT_FILE`` so the bundled file
    (which a packaged production build relies on as the source of truth)
    can stay second in the precedence list without breaking dev/test
    workflows.
    """
    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))

    # Drop a prod-content variant.json next to local_runtime to mimic a
    # leftover ``release-cli generate --channel=stable`` run. Restore the
    # original (or delete if it was absent) in the cleanup phase.
    import local_runtime

    bundled = Path(local_runtime.__file__).resolve().parent / "variant.json"
    original = bundled.read_bytes() if bundled.exists() else None
    bundled.write_text(
        json.dumps(
            {
                "variant": "prod",
                "appName": "psh",
                "appId": "com.psh",
                "dataDir": "psh",
                "runtimeCommand": "psh-local-runtime",
                "cliCommand": "psh",
            }
        )
    )

    beta_file = tmp_path / "variant.beta.json"
    beta_file.write_text(json.dumps(_beta_variant_payload()))

    try:
        monkeypatch.setenv("PSH_VARIANT_FILE", str(beta_file))
        monkeypatch.delenv("PSH_VARIANT", raising=False)
        monkeypatch.delenv("PSH_HOME", raising=False)
        monkeypatch.delenv("PSH_DATA_DIR", raising=False)
        monkeypatch.delenv("PSH_RUNTIME_HOME", raising=False)

        settings = _fresh_settings_module()

        # Explicit file path wins over the stale prod bundled.
        assert settings.VARIANT["variant"] == "beta"
        assert settings.data_dir() == fake_home / ".psh-beta"
        assert settings._runtime_install_root() == fake_home / ".psh-beta" / "runtime"
    finally:
        if original is None:
            bundled.unlink(missing_ok=True)
        else:
            bundled.write_bytes(original)


def test_runtime_service_url_env_overrides_generic_service_urls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SUPABASE_URL", "http://supabase_kong:8000")
    monkeypatch.setenv("RUNTIME_SUPABASE_URL", "http://127.0.0.1:54321")
    monkeypatch.setenv("SUPABASE_ANON_KEY", "shared-anon")
    monkeypatch.setenv("RUNTIME_SUPABASE_ANON_KEY", "runtime-anon")
    monkeypatch.setenv("API_GATEWAY_URL", "http://api_gateway:8000")
    monkeypatch.setenv("RUNTIME_API_GATEWAY_URL", "http://127.0.0.1:8000")
    monkeypatch.setenv("REGISTRY_URL", "http://registry:8001")
    monkeypatch.setenv("RUNTIME_REGISTRY_URL", "http://127.0.0.1:8001")

    settings = _fresh_settings_module()
    runtime_settings = settings.RuntimeSettings()

    assert runtime_settings.supabase_url == "http://127.0.0.1:54321"
    assert runtime_settings.supabase_anon_key == "runtime-anon"
    assert runtime_settings.api_gateway_url == "http://127.0.0.1:8000"
    assert runtime_settings.registry_url == "http://127.0.0.1:8001"


def test_packaged_prod_runtime_has_no_hosted_defaults_when_service_config_is_missing(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    variant_file = tmp_path / "variant.prod.json"
    variant_file.write_text(
        json.dumps(
            {
                "variant": "prod",
                "appName": "psh",
                "appId": "com.psh",
                "dataDir": "psh",
                "runtimeCommand": "psh-local-runtime",
                "cliCommand": "psh",
            }
        )
    )
    monkeypatch.setenv("PSH_VARIANT_FILE", str(variant_file))
    _clear_runtime_service_env(monkeypatch)

    settings = _fresh_settings_module()
    runtime_settings = settings.RuntimeSettings(_env_file=None)

    # No hosted service is baked into source: release builds embed their own.
    assert runtime_settings.api_gateway_url is None
    assert runtime_settings.registry_url is None
    assert runtime_settings.supabase_url is None
    assert runtime_settings.supabase_anon_key is None
    assert runtime_settings.web_client_bff_url is None


@pytest.mark.parametrize("variant", ["prod", "dev"])
def test_packaged_runtime_uses_release_embedded_service_config_and_secret(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    variant: str,
) -> None:
    import local_runtime.embedded_release as embedded_release

    variant_file = tmp_path / f"variant.{variant}.json"
    variant_file.write_text(
        json.dumps(
            {
                "variant": variant,
                "appName": "psh",
                "appId": "com.psh",
                "dataDir": "psh",
                "runtimeCommand": "psh-local-runtime",
                "cliCommand": "psh",
            }
        )
    )
    monkeypatch.setenv("PSH_VARIANT_FILE", str(variant_file))
    monkeypatch.delenv("DEV_MODE", raising=False)
    _clear_runtime_service_env(monkeypatch)
    monkeypatch.setattr(
        embedded_release,
        "EMBEDDED_RELEASE_CONFIG",
        {
            "api_gateway_url": "https://gateway.embedded.example",
            "registry_url": "https://registry.embedded.example",
            "supabase_url": "https://supabase.embedded.example",
            "supabase_anon_key": "embedded-anon-key",
            "web_client_bff_url": "https://bff.embedded.example",
            "psh_mesh_secret": "embedded-mesh-secret-for-test",
        },
    )

    settings = _fresh_settings_module()
    runtime_settings = settings.RuntimeSettings(_env_file=None)

    assert runtime_settings.dev_mode is (variant == "dev")
    assert runtime_settings.api_gateway_url == "https://gateway.embedded.example"
    assert runtime_settings.registry_url == "https://registry.embedded.example"
    assert runtime_settings.supabase_url == "https://supabase.embedded.example"
    assert runtime_settings.supabase_anon_key == "embedded-anon-key"
    assert runtime_settings.web_client_bff_url == "https://bff.embedded.example"
    assert runtime_settings.psh_mesh_secret == "embedded-mesh-secret-for-test"
    assert "embedded-mesh-secret-for-test" not in repr(runtime_settings)


@pytest.mark.parametrize("dev_mode", [False, True])
def test_service_overrides_win_over_packaged_defaults(
    monkeypatch: pytest.MonkeyPatch,
    dev_mode: bool,
) -> None:
    import local_runtime.embedded_release as embedded_release

    _clear_runtime_service_env(monkeypatch)
    monkeypatch.setattr(
        embedded_release,
        "EMBEDDED_RELEASE_CONFIG",
        {
            "api_gateway_url": "https://gateway.embedded.example",
            "registry_url": "https://registry.embedded.example",
            "supabase_url": "https://supabase.embedded.example",
            "supabase_anon_key": "embedded-anon-key",
            "web_client_bff_url": "https://bff.embedded.example",
        },
    )
    monkeypatch.setenv("RUNTIME_API_GATEWAY_URL", "http://gateway.override.test")
    monkeypatch.setenv("RUNTIME_REGISTRY_URL", "http://registry.override.test")
    monkeypatch.setenv("RUNTIME_SUPABASE_URL", "http://supabase.override.test")
    monkeypatch.setenv("RUNTIME_WEB_CLIENT_BFF_URL", "http://bff.override.test")
    settings = _fresh_settings_module()
    runtime_settings = settings.RuntimeSettings(_env_file=None, dev_mode=dev_mode)

    assert runtime_settings.api_gateway_url == "http://gateway.override.test"
    assert runtime_settings.registry_url == "http://registry.override.test"
    assert runtime_settings.supabase_url == "http://supabase.override.test"
    assert runtime_settings.web_client_bff_url == "http://bff.override.test"
    # Without an anon-key override, the embedded key still applies.
    assert runtime_settings.supabase_anon_key == "embedded-anon-key"

    monkeypatch.setenv("SUPABASE_ANON_KEY", "override-anon-key")
    assert settings.RuntimeSettings(_env_file=None, dev_mode=dev_mode).supabase_anon_key == "override-anon-key"


def test_release_runtime_starts_without_any_cloud_config(monkeypatch: pytest.MonkeyPatch) -> None:
    import local_runtime.embedded_release as embedded_release

    _clear_runtime_service_env(monkeypatch)
    monkeypatch.setattr(embedded_release, "EMBEDDED_RELEASE_CONFIG", {})
    settings = _fresh_settings_module()

    runtime_settings = settings.RuntimeSettings(_env_file=None, environment="production", dev_mode=False)

    assert runtime_settings.supabase_url is None
    assert runtime_settings.supabase_anon_key is None
    assert not runtime_settings.psh_mesh_secret


def test_packaged_dev_partial_service_config_does_not_invent_hosted_defaults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import local_runtime.embedded_release as embedded_release

    _clear_runtime_service_env(monkeypatch)
    monkeypatch.setattr(
        embedded_release,
        "EMBEDDED_RELEASE_CONFIG",
        {
            "registry_url": "https://registry.embedded.example",
        },
    )
    settings = _fresh_settings_module()
    runtime_settings = settings.RuntimeSettings(_env_file=None, dev_mode=True)

    assert runtime_settings.registry_url == "https://registry.embedded.example"
    assert runtime_settings.api_gateway_url is None
    assert runtime_settings.supabase_url is None
    assert runtime_settings.supabase_anon_key is None
    assert runtime_settings.web_client_bff_url is None


def test_packaged_runtime_prefers_embedded_variant_over_environment(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import local_runtime.embedded_release as embedded_release

    ambient_variant = tmp_path / "variant.dev.json"
    ambient_variant.write_text(
        json.dumps(
            {
                "variant": "dev",
                "appName": "psh Dev",
                "appId": "com.psh.dev",
                "dataDir": "psh-dev",
                "runtimeCommand": "psh-local-runtime-dev",
                "cliCommand": "psh-dev",
                "cliPackageName": "psh-cli-dev",
                "electronUpdateChannel": "latest",
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("PSH_VARIANT", "dev")
    monkeypatch.setenv("PSH_VARIANT_FILE", str(ambient_variant))
    monkeypatch.setattr(
        embedded_release,
        "EMBEDDED_VARIANT",
        _beta_variant_payload(),
    )

    settings = _fresh_settings_module()

    assert settings.VARIANT["variant"] == "beta"
    assert settings.VARIANT["dataDir"] == "psh-beta"
    assert settings.VARIANT["runtimeCommand"] == "psh-local-runtime-beta"


def test_environment_overrides_release_embedded_secret(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import local_runtime.embedded_release as embedded_release

    monkeypatch.delenv("PSH_MESH_SECRET", raising=False)
    monkeypatch.setattr(
        embedded_release,
        "EMBEDDED_RELEASE_CONFIG",
        {"psh_mesh_secret": "embedded-mesh-secret-for-test"},
    )

    settings = _fresh_settings_module()
    assert settings.RuntimeSettings(_env_file=None).psh_mesh_secret == ("embedded-mesh-secret-for-test")

    monkeypatch.setenv("PSH_MESH_SECRET", "mesh-secret-from-env")
    settings = _fresh_settings_module()
    assert settings.RuntimeSettings(_env_file=None).psh_mesh_secret == "mesh-secret-from-env"
    assert "mesh-secret-from-env" not in repr(settings.RuntimeSettings(_env_file=None))


def test_stale_runtime_config_is_ignored(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import local_runtime.embedded_release as embedded_release

    runtime_root = tmp_path / "runtime"
    config_path = runtime_root / "versions" / "1.2.3" / "config.json"
    config_path.parent.mkdir(parents=True)
    config_path.write_text('{"registry_url": "http://127.0.0.1:8001", "psh_mesh_secret": "stale-mesh-secret"}')
    monkeypatch.setenv("PSH_RUNTIME_HOME", str(runtime_root))
    monkeypatch.setenv("PSH_RUNTIME_VERSION", "1.2.3")
    monkeypatch.delenv("PSH_MESH_SECRET", raising=False)
    monkeypatch.setattr(
        embedded_release,
        "EMBEDDED_RELEASE_CONFIG",
        {"psh_mesh_secret": "embedded-mesh-secret-for-test"},
    )

    settings = _fresh_settings_module()

    assert settings.RuntimeSettings(_env_file=None).psh_mesh_secret == ("embedded-mesh-secret-for-test")
    # The stale file's registry URL is not picked up either.
    assert settings.RuntimeSettings(_env_file=None).registry_url is None


def test_source_dev_runtime_does_not_fall_back_to_production_dns(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    variant_file = tmp_path / "variant.dev.json"
    variant_file.write_text(
        json.dumps(
            {
                "variant": "dev",
                "appName": "psh Dev",
                "appId": "com.psh.dev",
                "dataDir": "psh-dev",
                "runtimeCommand": "psh-local-runtime-dev",
                "cliCommand": "psh-dev",
            }
        )
    )
    monkeypatch.setenv("PSH_VARIANT_FILE", str(variant_file))
    _clear_runtime_service_env(monkeypatch)

    settings = _fresh_settings_module()
    runtime_settings = settings.RuntimeSettings(_env_file=None)

    assert runtime_settings.api_gateway_url is None
    assert runtime_settings.registry_url is None
    assert runtime_settings.supabase_url is None
    assert runtime_settings.supabase_anon_key is None
    assert runtime_settings.web_client_bff_url is None


def test_aif_gitlab_pat_is_unset_by_default_and_read_from_env_aliases(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    """No token is embedded; env/dotenv supply one."""
    for name in (
        "GITLAB_PAT",
        "AIF_CATALOG_GITLAB_PAT",
        "GITLAB_PRIVATE_TOKEN",
        "GITLAB_TOKEN",
        "PSH_RELEASE_FEED_TOKEN",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("PSH_RUNTIME_HOME", str(tmp_path / "runtime-home"))

    # 1. No env var -> no token.
    settings_mod = _fresh_settings_module()
    assert settings_mod.RuntimeSettings(_env_file=None).gitlab_pat == ""

    # 2. GITLAB_PAT is the direct runtime override.
    monkeypatch.setenv("GITLAB_PAT", "from-env")
    settings_mod = _fresh_settings_module()
    assert settings_mod.RuntimeSettings(_env_file=None).gitlab_pat == "from-env"

    # 3. infra.env-style GitLab tokens are also accepted for desktop dev.
    monkeypatch.delenv("GITLAB_PAT", raising=False)
    monkeypatch.setenv("GITLAB_PRIVATE_TOKEN", "from-infra-env")
    settings_mod = _fresh_settings_module()
    assert settings_mod.RuntimeSettings(_env_file=None).gitlab_pat == "from-infra-env"

    monkeypatch.delenv("GITLAB_PRIVATE_TOKEN", raising=False)
    monkeypatch.setenv("AIF_CATALOG_GITLAB_PAT", "from-aif-env")
    settings_mod = _fresh_settings_module()
    assert settings_mod.RuntimeSettings(_env_file=None).gitlab_pat == "from-aif-env"


def test_runtime_config_file_cannot_override_runtime_settings(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import local_runtime.embedded_release as embedded_release

    runtime_root = tmp_path / "runtime"
    config_path = runtime_root / "versions" / "1.2.3" / "config.json"
    config_path.parent.mkdir(parents=True)
    config_path.write_text(
        '{"registry_url": "https://registry.example.test", "psh_mesh_secret": "mesh-secret-from-install"}',
        encoding="utf-8",
    )
    monkeypatch.setenv("PSH_RUNTIME_HOME", str(runtime_root))
    monkeypatch.setenv("PSH_RUNTIME_VERSION", "1.2.3")
    monkeypatch.delenv("RUNTIME_REGISTRY_URL", raising=False)
    monkeypatch.delenv("REGISTRY_URL", raising=False)
    monkeypatch.delenv("PSH_MESH_SECRET", raising=False)
    monkeypatch.setattr(
        embedded_release,
        "EMBEDDED_RELEASE_CONFIG",
        {
            "registry_url": "https://registry.embedded.example",
            "psh_mesh_secret": "embedded-mesh-secret-for-test",
        },
    )

    settings = _fresh_settings_module()

    assert settings.RuntimeSettings(_env_file=None).registry_url == ("https://registry.embedded.example")
    assert settings.RuntimeSettings(_env_file=None).psh_mesh_secret == ("embedded-mesh-secret-for-test")


def test_get_settings_uses_ttl_cache(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("PSH_RUNTIME_HOME", str(tmp_path / "runtime-home"))
    settings = _fresh_settings_module()

    assert settings.get_settings.cache.ttl == settings._SETTINGS_CACHE_TTL_SECONDS

    first = settings.get_settings()
    assert settings.get_settings() is first

    settings.get_settings.cache_clear()
    assert settings.get_settings() is not first


def test_public_secrets_env_aliases_are_ignored_by_runtime(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("PSH_RUNTIME_HOME", str(tmp_path / "runtime-home"))
    for name in (
        "PSH_DESKTOP_SECRETS_URL",
        "DESKTOP_SECRETS_URL",
        "PSH_DESKTOP_UPDATE_SECRETS_URL",
        "DESKTOP_UPDATE_SECRETS_URL",
        "PSH_DESKTOP_SECRETS_KEY",
        "DESKTOP_SECRETS_KEY",
        "PSH_DESKTOP_UPDATE_SECRETS_KEY",
        "DESKTOP_UPDATE_SECRETS_KEY",
        "SECRETS_KEY",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("PSH_PUBLIC_SECRETS_URL", "https://public.example.test/secrets.json")
    monkeypatch.setenv("PSH_PUBLIC_SECRETS_KEY", "public-secret-key")
    monkeypatch.setenv("PSH_PUBLIC_SECRETS_KEY_ENCODING", "base64url")

    settings = _fresh_settings_module()
    runtime_settings = settings.RuntimeSettings(_env_file=None)

    assert not hasattr(runtime_settings, "public_secrets_url")
    assert not hasattr(runtime_settings, "public_secrets_key")
    assert not hasattr(runtime_settings, "public_secrets_key_encoding")


def test_desktop_packaging_public_secrets_aliases_are_ignored_by_runtime(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("PSH_RUNTIME_HOME", str(tmp_path / "runtime-home"))
    for name in (
        "PSH_PUBLIC_SECRETS_URL",
        "DESKTOP_SECRETS_URL",
        "PSH_DESKTOP_UPDATE_SECRETS_URL",
        "DESKTOP_UPDATE_SECRETS_URL",
        "PSH_PUBLIC_SECRETS_KEY",
        "DESKTOP_SECRETS_KEY",
        "PSH_DESKTOP_UPDATE_SECRETS_KEY",
        "DESKTOP_UPDATE_SECRETS_KEY",
        "SECRETS_KEY",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("PSH_DESKTOP_SECRETS_URL", "https://public.example.test/secrets.json")
    monkeypatch.setenv("PSH_DESKTOP_SECRETS_KEY", "desktop-secret-key")

    settings = _fresh_settings_module()
    runtime_settings = settings.RuntimeSettings(_env_file=None)

    assert not hasattr(runtime_settings, "public_secrets_url")
    assert not hasattr(runtime_settings, "public_secrets_key")


def test_stale_runtime_config_ignores_public_secret_pointer(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    runtime_root = tmp_path / "runtime"
    runtime_root.mkdir()
    (runtime_root / "config.json").write_text(
        json.dumps(
            {
                "public_secrets_url": "https://public.example.test/secrets.json",
                "public_secrets_key": "runtime-config-key",
                "public_secrets_key_encoding": "hex",
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("PSH_RUNTIME_HOME", str(runtime_root))
    for name in (
        "PSH_PUBLIC_SECRETS_URL",
        "PSH_DESKTOP_SECRETS_URL",
        "DESKTOP_SECRETS_URL",
        "PSH_DESKTOP_UPDATE_SECRETS_URL",
        "DESKTOP_UPDATE_SECRETS_URL",
        "PSH_PUBLIC_SECRETS_KEY",
        "PSH_DESKTOP_SECRETS_KEY",
        "DESKTOP_SECRETS_KEY",
        "PSH_DESKTOP_UPDATE_SECRETS_KEY",
        "DESKTOP_UPDATE_SECRETS_KEY",
        "SECRETS_KEY",
        "PSH_PUBLIC_SECRETS_KEY_ENCODING",
    ):
        monkeypatch.delenv(name, raising=False)

    settings = _fresh_settings_module()
    runtime_settings = settings.RuntimeSettings(_env_file=None)

    assert not hasattr(runtime_settings, "public_secrets_url")
    assert not hasattr(runtime_settings, "public_secrets_key")
    assert not hasattr(runtime_settings, "public_secrets_key_encoding")


def test_stale_runtime_config_ignores_oss_settings(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    runtime_root = tmp_path / "runtime"
    runtime_root.mkdir()
    (runtime_root / "config.json").write_text(
        json.dumps(
            {
                "oss_access_key_id": "config-key",
                "oss_access_key_secret": "config-secret",
                "oss_endpoint_host": "oss.example.test",
                "oss_bucket": "image-upload-bucket",
                "oss_region": "config-region",
                "oss_scheme": "https",
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("PSH_RUNTIME_HOME", str(runtime_root))
    for name in (
        "OSS_ACCESS_KEY_ID",
        "OSS_ACCESS_KEY_SECRET",
        "OSS_ENDPOINT_HOST",
        "OSS_BUCKET",
        "OSS_REGION",
        "OSS_SCHEME",
    ):
        monkeypatch.delenv(name, raising=False)

    settings = _fresh_settings_module()
    runtime_settings = settings.RuntimeSettings(_env_file=None)

    assert not hasattr(runtime_settings, "oss_access_key_id")
    assert not hasattr(runtime_settings, "oss_access_key_secret")
    assert not hasattr(runtime_settings, "oss_endpoint_host")
    assert not hasattr(runtime_settings, "oss_bucket")
    assert not hasattr(runtime_settings, "oss_region")
    assert not hasattr(runtime_settings, "oss_scheme")


def test_runtime_settings_do_not_fetch_public_secrets(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = _fresh_settings_module()

    runtime_settings = settings.RuntimeSettings(_env_file=None)

    assert not hasattr(settings, "public_secrets_settings_source")
    assert not hasattr(runtime_settings, "public_secrets_url")


def test_gitlab_pat_is_empty_and_hidden_when_env_absent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    for name in ("GITLAB_PAT", "AIF_CATALOG_GITLAB_PAT", "GITLAB_PRIVATE_TOKEN", "GITLAB_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    settings = _fresh_settings_module()

    assert settings.RuntimeSettings(_env_file=None).gitlab_pat == ""
    monkeypatch.setenv("GITLAB_PAT", "from-env-secret")
    assert "from-env-secret" not in repr(_fresh_settings_module().RuntimeSettings(_env_file=None))


def test_legacy_dir_migrated_on_first_call(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    # Set up a fake darwin layout: legacy data lives at ~/Library/Application Support/psh*
    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    monkeypatch.delenv("PSH_DATA_DIR", raising=False)
    monkeypatch.delenv("PSH_HOME", raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.setattr(sys, "platform", "darwin")

    # Pre-create the legacy path with a marker file.
    settings = _fresh_settings_module()
    app_name = settings.VARIANT.get("dataDir", "psh")
    legacy = fake_home / "Library" / "Application Support" / app_name
    legacy.mkdir(parents=True)
    (legacy / "marker.txt").write_text("hello")

    # Re-import after platform stub so _migrate_legacy_data_dir sees darwin.
    settings = _fresh_settings_module()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    monkeypatch.setattr(sys, "platform", "darwin")
    resolved = settings.data_dir()

    # The legacy folder moved to ~/.<app_name> and the marker came along.
    assert resolved == fake_home / f".{app_name}"
    assert (resolved / "marker.txt").read_text() == "hello"
    assert not legacy.exists()


def test_no_migration_when_new_path_exists(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    monkeypatch.delenv("PSH_DATA_DIR", raising=False)
    monkeypatch.delenv("PSH_HOME", raising=False)
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)

    settings = _fresh_settings_module()
    app_name = settings.VARIANT.get("dataDir", "psh")

    # Both old and new exist; migration must not clobber new.
    legacy = fake_home / "Library" / "Application Support" / app_name
    legacy.mkdir(parents=True)
    (legacy / "old.txt").write_text("old")
    new = fake_home / f".{app_name}"
    new.mkdir()
    (new / "new.txt").write_text("new")

    monkeypatch.setattr(Path, "home", classmethod(lambda cls: fake_home))
    settings = _fresh_settings_module()
    resolved = settings.data_dir()

    assert resolved == new
    assert (new / "new.txt").read_text() == "new"
    # Legacy untouched (only safe outcome — we didn't merge).
    assert (legacy / "old.txt").read_text() == "old"


@pytest.mark.parametrize("platform_key", ["darwin-arm64", "linux-x64", "win32-x64"])
@pytest.mark.parametrize("scope", [None, "signed-in-user"])
def test_historical_instance_fingerprint_ignores_current_desktop_log_override(monkeypatch, platform_key, scope):
    settings = _fresh_settings_module()
    monkeypatch.setenv("PSH_RUNTIME_INSTANCE", "desktop")
    monkeypatch.setenv("PSH_RUNTIME_CLIENT_UID", "persistent-desktop-client")
    monkeypatch.setenv("PSH_RUNTIME_PLATFORM_KEY", platform_key)
    monkeypatch.setenv("PSH_RUNTIME_VERSION", "26.910.0-beta.16")
    monkeypatch.delenv("PSH_RUNTIME_LOG_ID", raising=False)
    older = settings.runtime_instance_log_id(scope, runtime_version="26.909.0-beta.30")
    current = settings.runtime_instance_log_id(scope)
    assert older != current
    monkeypatch.setenv("PSH_RUNTIME_LOG_ID", current)
    assert settings.runtime_instance_log_id(scope) == current
    assert settings.runtime_instance_log_id(scope, runtime_version="26.909.0-beta.30") == older
    monkeypatch.setenv("PSH_RUNTIME_LOG_ID", "custom-current-id")
    assert settings.runtime_instance_log_id(scope) == "custom-current-id"
    assert settings.runtime_instance_log_id(scope, runtime_version="26.909.0-beta.30") == older


def test_scoped_runtime_owns_data_as_its_scope_user(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("CLI_USER_ID", raising=False)
    monkeypatch.setenv("USER", "remote-os-account")
    settings = _fresh_settings_module()

    scoped = settings.RuntimeSettings(_env_file=None, scope_user_id="desktop-user")
    unscoped = settings.RuntimeSettings(_env_file=None)

    assert scoped.default_user_id == "desktop-user"
    assert unscoped.default_user_id == "remote-os-account"
