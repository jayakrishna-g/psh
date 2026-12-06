"""The local profile: who is using Cairnly on this machine.

Cairnly works without any account. The local profile is the identity shown in the
app (name, avatar), and its ``id`` owns local chats, workspaces and tasks. A
Cairnly Cloud sign-in is separate and optional; it never changes the profile's id.

The profile lives in ``<data dir>/profile.json``. The runtime settles its ``id``
once at startup (see ``profile/owner.py``); editing the profile never changes it.
"""

from __future__ import annotations

import getpass
import json
import os
import tempfile
from pathlib import Path
from typing import Any

import structlog
from pydantic import BaseModel, Field

from local_runtime.settings import RuntimeSettings, data_dir

logger = structlog.get_logger(__name__)

PROFILE_FILENAME = "profile.json"
MAX_DISPLAY_NAME_LENGTH = 80


class LocalProfile(BaseModel):
    id: str
    display_name: str
    email: str | None = None
    avatar_url: str | None = None


class LocalProfileUpdate(BaseModel):
    display_name: str | None = Field(default=None, max_length=MAX_DISPLAY_NAME_LENGTH)
    avatar_url: str | None = None


def profile_path(settings: RuntimeSettings) -> Path:
    return data_dir(settings.scope_user_id) / PROFILE_FILENAME


def read_stored_profile(path: Path) -> dict[str, Any]:
    """The stored profile, or nothing when it is missing or not valid JSON.

    Any other read failure raises: an owner id that merely could not be read
    must not be mistaken for a missing one and replaced.
    """
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except ValueError:
        logger.warning("Ignoring invalid local profile", path=str(path), exc_info=True)
        return {}
    return raw if isinstance(raw, dict) else {}


def write_stored_profile(path: Path, stored: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".profile-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(stored, handle, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _clean(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def load_local_profile(settings: RuntimeSettings) -> LocalProfile:
    stored = read_stored_profile(profile_path(settings))
    # A settled id is an opaque string, so show the OS account name instead.
    fallback_name = getpass.getuser() if stored.get("id") == settings.default_user_id else settings.default_user_id
    return LocalProfile(
        id=settings.default_user_id,
        display_name=_clean(stored.get("display_name")) or fallback_name,
        email=settings.default_user_email,
        avatar_url=_clean(stored.get("avatar_url")),
    )


def update_local_profile(settings: RuntimeSettings, update: LocalProfileUpdate) -> LocalProfile:
    path = profile_path(settings)
    stored = read_stored_profile(path)
    for field in update.model_fields_set:
        value = _clean(getattr(update, field))
        if value is None:
            stored.pop(field, None)
        else:
            stored[field] = value
    write_stored_profile(path, stored)
    return load_local_profile(settings)
