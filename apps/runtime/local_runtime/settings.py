"""Runtime settings and XDG-compliant data directory resolution."""

from __future__ import annotations

import getpass
import hashlib
import json
import os
import platform
import re
import shutil
import sys
from pathlib import Path
from typing import Literal

from cachetools.func import ttl_cache
from pydantic import AliasChoices, Field, field_validator
from pydantic_settings import (
    BaseSettings,
    PydanticBaseSettingsSource,
    SettingsConfigDict,
)

from local_runtime.acp.config import AcpHarnessConfig
from local_runtime.embedded_release import embedded_release_value, embedded_runtime_variant
from local_runtime.network.connectivity import DEFAULT_INTERNET_PROBE_URL
from local_runtime.version import get_runtime_version

# apps/runtime/local_runtime/settings.py -> the repository root, which holds the
# desktop-only infra.env and the variant manifests.
_REPO_ROOT = Path(__file__).resolve().parents[3]

_BUILTIN_VARIANTS: dict[str, dict[str, str]] = {
    "prod": {
        "variant": "prod",
        "appName": "psh",
        "appId": "com.psh",
        "dataDir": "psh",
        "runtimeCommand": "psh-local-runtime",
        "cliCommand": "psh",
        "cliPackageName": "psh-cli",
    },
    "beta": {
        "variant": "beta",
        "appName": "pshBeta",
        "appId": "com.psh.beta",
        "dataDir": "psh-beta",
        "runtimeCommand": "psh-local-runtime-beta",
        "cliCommand": "psh-beta",
        "cliPackageName": "psh-cli-beta",
        "electronUpdateChannel": "beta",
    },
    "nightly": {
        "variant": "nightly",
        "appName": "psh Nightly",
        "appId": "com.psh.nightly",
        "dataDir": "psh-nightly",
        "runtimeCommand": "psh-local-runtime-nightly",
        "cliCommand": "psh-nightly",
        "cliPackageName": "psh-cli-nightly",
        "electronUpdateChannel": "nightly",
    },
    "dev": {
        "variant": "dev",
        "appName": "psh Dev",
        "appId": "com.psh.dev",
        "dataDir": "psh-dev",
        "runtimeCommand": "psh-local-runtime-dev",
        "cliCommand": "psh-dev",
        "cliPackageName": "psh-cli-dev",
        "electronUpdateChannel": "latest",
    },
}


# ---------------------------------------------------------------------------
# Variant manifest — read once, used for data directory and app identity
# ---------------------------------------------------------------------------


def _load_variant() -> dict[str, str]:
    """Load the variant manifest.

    Resolution order:
    1. Variant embedded in the packaged runtime wheel. This is authoritative
       for shipped runtimes and cannot be redirected by ambient environment.
    2. ``PSH_VARIANT_FILE`` env var for editable source development and tests.
    3. Bundled ``variant.json`` next to an unpackaged source installation.
    4. ``PSH_VARIANT`` env var (fallback when no bundled file is present —
       typical for unpackaged dev shells before any ``release-cli generate``
       run).
    5. Default prod values.

    Tests should prefer ``PSH_VARIANT_FILE`` over ``PSH_VARIANT`` so a
    stale generated ``variant.json`` in the source tree does not shadow
    the requested variant.
    """
    embedded_variant = embedded_runtime_variant()
    if embedded_variant:
        return {**_BUILTIN_VARIANTS["prod"], **embedded_variant}

    env_path = os.environ.get("PSH_VARIANT_FILE")
    if env_path:
        p = Path(env_path)
        if p.exists():
            return json.loads(p.read_text(encoding="utf-8"))

    for bundled in (
        _REPO_ROOT / "variant.json",
        Path(__file__).resolve().parent / "variant.json",
    ):
        if bundled.exists():
            return {**_BUILTIN_VARIANTS["prod"], **json.loads(bundled.read_text(encoding="utf-8"))}

    variant_name = os.environ.get("PSH_VARIANT")
    if variant_name and variant_name in _BUILTIN_VARIANTS:
        return _BUILTIN_VARIANTS[variant_name]

    return _BUILTIN_VARIANTS["prod"]


VARIANT = _load_variant()


_SETTINGS_CACHE_TTL_SECONDS = 60

# Hosted service URLs are not baked into source: release builds embed them
# (see hatch_build.py) and everything else reads them from the environment.
_PROD_API_GATEWAY_URL = embedded_release_value("api_gateway_url") or None
_PROD_REGISTRY_URL = embedded_release_value("registry_url") or None
# Supabase project for sign-in. Release builds embed it (see hatch_build.py);
# the anon key is a public client key, not a secret.
_PROD_SUPABASE_URL = embedded_release_value("supabase_url") or None
_PROD_SUPABASE_ANON_KEY = embedded_release_value("supabase_anon_key") or None
PROD_WEB_CLIENT_BFF_URL = embedded_release_value("web_client_bff_url") or None
_EMBEDDED_PSH_MESH_SECRET = embedded_release_value("psh_mesh_secret")


def _psh_home() -> Path:
    if override := os.getenv("PSH_HOME"):
        return Path(override).expanduser()
    return Path.home() / f".{VARIANT.get('dataDir', 'psh')}"


def psh_home() -> Path:
    """The variant's data folder (``~/.psh``, ``~/.psh-beta``…), before any user scope."""
    return _psh_home()


def _runtime_install_root() -> Path:
    if override := os.getenv("PSH_RUNTIME_HOME"):
        return Path(override).expanduser()
    return _psh_home() / "runtime"


def runtime_install_root() -> Path:
    """Return the variant-scoped runtime installation root."""

    return _runtime_install_root()


def _runtime_log_root() -> Path:
    if override := os.getenv("PSH_LOG_DIR"):
        return Path(override).expanduser()
    return _psh_home() / "logs"


_RUNTIME_PATH_SEGMENT_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _runtime_path_segment(value: str | None, fallback: str) -> str:
    normalized = _RUNTIME_PATH_SEGMENT_RE.sub("-", (value or "").strip()).strip("-")
    if not normalized or normalized in {".", ".."}:
        return fallback
    return normalized


def runtime_instance_name() -> str:
    return _runtime_path_segment(os.getenv("PSH_RUNTIME_INSTANCE"), "default")


def runtime_location() -> Literal["local", "remote"]:
    return "remote" if os.getenv("PSH_RUNTIME_LOCATION", "").strip().lower() == "remote" else "local"


def runtime_host_name() -> str | None:
    explicit = os.getenv("PSH_RUNTIME_HOST_LABEL", "").strip()
    value = explicit or platform.node().strip()
    return value[:128] or None


def runtime_instance_scope(user_id: str | None = None) -> str:
    return _runtime_path_segment(user_id, "user-default")


def runtime_instance_client_uid() -> str:
    uid = os.getenv("PSH_RUNTIME_CLIENT_UID", "").strip()
    if not uid:
        return "client-default"
    return hashlib.sha256(uid.encode("utf-8")).hexdigest()[:16]


def runtime_platform_key() -> str:
    explicit = os.getenv("PSH_RUNTIME_PLATFORM_KEY")
    if explicit:
        return _runtime_path_segment(explicit, "unknown-platform")
    machine = platform.machine().lower()
    arch = {
        "amd64": "x64",
        "x86_64": "x64",
        "aarch64": "arm64",
    }.get(machine, machine or "unknown")
    return _runtime_path_segment(f"{sys.platform}-{arch}", "unknown-platform")


def _runtime_instance_version() -> str:
    return _runtime_path_segment(
        os.getenv("PSH_RUNTIME_VERSION") or get_runtime_version(),
        "unknown-version",
    )


def runtime_instance_dir(user_id: str | None = None) -> Path:
    if override := os.getenv("PSH_RUNTIME_INSTANCE_DIR"):
        return Path(override).expanduser()
    return _runtime_install_root() / "instances" / runtime_instance_log_id(user_id)


def runtime_instance_log_id(user_id: str | None = None, *, runtime_version: str | None = None) -> str:
    explicit = os.getenv("PSH_RUNTIME_LOG_ID")
    # Desktop pins the current instance ID in its launch environment. An
    # explicit version asks for a fingerprint (e.g. a legacy upgrade owner),
    # so the current instance override must not replace that calculation.
    if explicit and runtime_version is None:
        return _runtime_path_segment(explicit, "default")
    fingerprint = json.dumps(
        {
            "runtimeVersion": (
                _runtime_path_segment(runtime_version, "unknown-version")
                if runtime_version is not None
                else _runtime_instance_version()
            ),
            "platformKey": runtime_platform_key(),
            "client": runtime_instance_name(),
            "clientUid": runtime_instance_client_uid(),
            # Preserve the historical default segment so existing daemon paths
            # do not rotate when the unused runtime-profile input is removed.
            "profile": "default",
            "scope": runtime_instance_scope(user_id),
        },
        separators=(",", ":"),
    )
    return hashlib.sha256(fingerprint.encode("utf-8")).hexdigest()[:16]


def runtime_instance_logs_root() -> Path:
    """The folder holding one log directory per runtime instance.

    Always ``<log root>/runtime``, whatever ``PSH_RUNTIME_LOG_DIR`` says: that
    override moves only the current instance's directory, possibly to any path
    at all, so its parent is not a folder this runtime owns.
    """
    return _runtime_log_root() / "runtime"


def runtime_logs_dir(user_id: str | None = None) -> Path:
    if override := os.getenv("PSH_RUNTIME_LOG_DIR"):
        return Path(override).expanduser()
    return runtime_instance_logs_root() / runtime_instance_log_id(user_id)


# ---------------------------------------------------------------------------
# Data directory — uses variant's dataDir (no if/else on dev vs prod)
# ---------------------------------------------------------------------------


def _base_data_dir() -> Path:
    """Return the runtime data directory.

    Uniform across platforms — ``~/.psh`` (prod), ``~/.psh-beta`` (beta), or
    ``~/.psh-dev`` (dev).
    Matches how dev-tool agents typically store data (``~/.claude``,
    ``~/.opencode``, etc.).

    The ``PSH_DATA_DIR`` env var, when set, overrides the path entirely —
    used by tests (and containerized environments that want to put data
    under a managed mount). One-shot migration from the legacy
    per-platform location runs the first time the default path is missing.
    """
    if override := os.getenv("PSH_DATA_DIR"):
        return Path(override)
    app_name = VARIANT.get("dataDir", "psh")
    new_path = _psh_home()
    _migrate_legacy_data_dir(new_path, app_name)
    if not os.getenv("PSH_HOME"):
        _migrate_pre_rename_data_dir(new_path)
    return new_path


# The app's earlier names, newest first: briefly Cairnly, before that Zod.
# Each left ``~/.<name>``, ``~/.<name>-dev``… holding ``<name>.db`` (and one
# per user-scoped folder).
_PRE_RENAME_NAMES = ("cairnly", "zod")
_DB_SUFFIXES = (".db", ".db-wal", ".db-shm")


def _migrate_pre_rename_data_dir(new_path: Path) -> None:
    """Move the newest data folder saved under an earlier name into this one, once.

    Runs while the new folder has no database of its own, so it still works
    when the desktop has already created the folder. What the new folder
    already holds is kept; the rest moves across. The old folder is removed
    once empty. Once one folder has moved, older ones are left alone.
    """
    for old_name in _PRE_RENAME_NAMES:
        if (new_path / "psh.db").exists():
            return
        _move_pre_rename_folder(new_path, old_name)


def _move_pre_rename_folder(new_path: Path, old_name: str) -> None:
    old_path = new_path.with_name(new_path.name.replace("psh", old_name))
    if old_path == new_path or not old_path.is_dir():
        return
    db_names = {f"{old_name}{suffix}": f"psh{suffix}" for suffix in _DB_SUFFIXES}
    try:
        new_path.mkdir(parents=True, exist_ok=True)
        for entry in list(old_path.iterdir()):
            target = new_path / db_names.get(entry.name, entry.name)
            if not target.exists():
                shutil.move(str(entry), str(target))
        for scoped in new_path.iterdir():
            if not scoped.is_dir():
                continue
            for old_db_name, new_db_name in db_names.items():
                old_db, new_db = scoped / old_db_name, scoped / new_db_name
                if old_db.exists() and not new_db.exists():
                    old_db.rename(new_db)
        if not any(old_path.iterdir()):
            old_path.rmdir()
    except OSError:
        return


_LEGACY_MIGRATION_DONE: set[str] = set()


def _migrate_legacy_data_dir(new_path: Path, app_name: str) -> None:
    """Move data from the old per-platform location into ``~/.<app_name>`` once.

    Idempotent: keeps a per-process set of completed app_names so we don't
    re-stat on every call. If the new path already exists, no migration is
    attempted (caller already has data there).
    """
    if app_name in _LEGACY_MIGRATION_DONE:
        return
    _LEGACY_MIGRATION_DONE.add(app_name)
    if new_path.exists():
        return

    candidates: list[Path] = []
    if sys.platform == "darwin":
        candidates.append(Path.home() / "Library" / "Application Support" / app_name)
    elif sys.platform == "win32":
        appdata = os.getenv("APPDATA")
        if appdata:
            candidates.append(Path(appdata) / app_name)
    candidates.append(Path.home() / ".local" / "share" / app_name)
    if xdg := os.getenv("XDG_DATA_HOME"):
        candidates.append(Path(xdg) / app_name)

    for legacy in candidates:
        if not legacy.exists():
            continue
        try:
            new_path.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(legacy), str(new_path))
            return
        except OSError:
            continue


def data_dir(user_id: str | None = None) -> Path:
    """Return the runtime data directory."""
    base = _base_data_dir()
    if user_id is None:
        return base
    return base / user_id


def _default_user_id() -> str:
    return os.getenv("CLI_USER_ID") or os.getenv("USER") or getpass.getuser() or "cli-user"


class RuntimeSettings(BaseSettings):
    """Configuration for the runtime daemon."""

    chat_index_refresh_interval_seconds: float = Field(default=60.0, gt=0, allow_inf_nan=False)

    model_config = SettingsConfigDict(
        env_file=(_REPO_ROOT / "config" / "infra.env",),
        env_file_encoding="utf-8",
        case_sensitive=False,
        populate_by_name=True,
        extra="ignore",
    )

    dev_mode: bool = Field(default=VARIANT.get("variant") == "dev")
    # URL fields default to None so the SDK ServiceLocator resolves them
    # from the registry's /services endpoint at runtime; explicit env var
    # still works as override.
    api_gateway_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("runtime_api_gateway_url", "api_gateway_url"),
    )
    registry_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("runtime_registry_url", "registry_url"),
    )
    internet_probe_url: str | None = Field(
        default=DEFAULT_INTERNET_PROBE_URL,
        validation_alias=AliasChoices(
            "runtime_internet_probe_url",
            "internet_probe_url",
        ),
    )
    supabase_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("runtime_supabase_url", "supabase_url"),
    )
    supabase_anon_key: str | None = Field(
        default=None,
        validation_alias=AliasChoices("runtime_supabase_anon_key", "supabase_anon_key"),
    )
    web_client_bff_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices("runtime_web_client_bff_url", "web_client_bff_url"),
    )
    # User's IANA timezone (e.g. "Asia/Shanghai", "America/Los_Angeles"). Set by
    # the desktop as a preference to override the runtime host's OS timezone,
    # which is used to resolve relative times ("today 4pm"). Unset/blank falls back to the host's local timezone.
    user_timezone: str | None = Field(
        default=None,
        validation_alias=AliasChoices("runtime_user_timezone", "user_timezone", "PSH_USER_TIMEZONE"),
    )
    # Scheduler knobs (see local_runtime/scheduled_tasks/service.py). Defaults
    # match the TDD: 2 concurrent background runs, auto-pause after 5
    # consecutive failures.
    scheduler_max_concurrent_runs: int = Field(default=2, ge=1)
    scheduler_auto_pause_threshold: int = Field(default=5, ge=1)
    #: Quiet period after start before any task fires; 0 disables it.
    scheduler_startup_grace_seconds: int = Field(default=120, ge=0)
    #: How long a run may last while waiting for background work it started.
    scheduler_max_run_seconds: int = Field(default=3 * 60 * 60, ge=60)
    psh_mesh_secret: str = Field(default=_EMBEDDED_PSH_MESH_SECRET, repr=False)
    # GitLab token for skill-catalog and workspace-template downloads. Nothing
    # is embedded: unset means those downloads go unauthenticated.
    gitlab_pat: str = Field(
        default="",
        repr=False,
        validation_alias=AliasChoices(
            "GITLAB_PAT",
            "AIF_CATALOG_GITLAB_PAT",
            "GITLAB_PRIVATE_TOKEN",
            "GITLAB_TOKEN",
            "gitlab_pat",
        ),
    )
    default_user_id: str = Field(default_factory=_default_user_id, validation_alias="cli_user_id")
    default_user_email: str | None = Field(default=None, validation_alias="cli_user_email")
    default_cwd: Path = Field(default_factory=Path.cwd)
    non_interactive: bool = Field(default=False)
    acp_harnesses: dict[str, AcpHarnessConfig] = Field(default_factory=dict, validation_alias="psh_acp_harnesses")
    # Model the auto-mode reviewer runs on. Unset means it follows the chat's
    # own model, which is what shipped first — a large reasoning model grading
    # its own actions, at its own price. Point this at something small and fast
    # to make the mode considerably cheaper.
    auto_review_llm_id: str | None = Field(default=None)
    # Name a new chat from its first prompt with the chat's own model
    # (chat/titles.py). Off, a chat keeps the title its client gave it.
    auto_title_chats: bool = Field(default=True)
    scope_user_id: str | None = Field(default=None)
    # Unset, these follow the user's data and instance directories.
    db_path: Path = Field(default_factory=lambda data: data_dir(data["scope_user_id"]) / "psh.db")
    lock_path: Path = Field(default_factory=lambda data: runtime_instance_dir(data["scope_user_id"]) / "runtime.lock")
    auth_path: Path | None = Field(default=None)
    bots_config_path: Path | None = Field(default=None, validation_alias="runtime_bots_config_path")

    # Deployment environment. dev_mode above is variant-driven; this is for
    # validators that fail on missing required vars in non-dev shipped runtimes.
    environment: str = Field(default="development")

    @field_validator("psh_mesh_secret", mode="before")
    @classmethod
    def _use_embedded_mesh_secret_when_blank(cls, value: object) -> object:
        if isinstance(value, str) and value.strip():
            return value
        return _EMBEDDED_PSH_MESH_SECRET

    def model_post_init(self, __context: object) -> None:
        if self.scope_user_id and "default_user_id" not in self.model_fields_set and not os.getenv("CLI_USER_ID"):
            # A scoped runtime (an SSH remote started with --user-id) owns its
            # data as the desktop's local user, not as the remote OS account,
            # so the same id owns chats on every machine.
            self.default_user_id = self.scope_user_id
        service_defaults: dict[str, str | None] = {
            "api_gateway_url": _PROD_API_GATEWAY_URL,
            "registry_url": _PROD_REGISTRY_URL,
            "supabase_url": _PROD_SUPABASE_URL,
            "supabase_anon_key": _PROD_SUPABASE_ANON_KEY,
            "web_client_bff_url": PROD_WEB_CLIENT_BFF_URL,
        }
        if self.dev_mode:
            # Packaged dev runtimes travel to remote machines without the
            # launching desktop's environment. Honor explicitly embedded URLs;
            # source dev still has no hosted defaults and uses local discovery.
            service_defaults = {key: embedded_release_value(key) or None for key in service_defaults}
        if any(service_defaults.values()):
            if not str(self.api_gateway_url or "").strip():
                self.api_gateway_url = service_defaults["api_gateway_url"]
            if not str(self.registry_url or "").strip():
                self.registry_url = service_defaults["registry_url"]
            if not str(self.supabase_url or "").strip():
                self.supabase_url = service_defaults["supabase_url"]
            if not str(self.supabase_anon_key or "").strip():
                self.supabase_anon_key = service_defaults["supabase_anon_key"]
            if not str(self.web_client_bff_url or "").strip():
                self.web_client_bff_url = service_defaults["web_client_bff_url"]

        d = data_dir(self.scope_user_id)
        if self.auth_path is None and self.scope_user_id is None:
            self.auth_path = d / "auth.json"

    @property
    def resolved_data_dir(self) -> Path:
        return data_dir(self.scope_user_id)

    @property
    def resolved_runtime_instance_dir(self) -> Path:
        return self.lock_path.parent

    @property
    def runtime_logs_dir(self) -> Path:
        return runtime_logs_dir(self.scope_user_id)

    @property
    def runtime_log_path(self) -> Path:
        return self.runtime_logs_dir / "runtime.log"


@ttl_cache(maxsize=1, ttl=_SETTINGS_CACHE_TTL_SECONDS)
def get_settings() -> RuntimeSettings:
    """Return cached runtime settings."""
    return RuntimeSettings()
