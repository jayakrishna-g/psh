"""Skills API schemas."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel


class SkillInfo(BaseModel):
    name: str
    description: str
    source_path: str | None = None
    scope: Literal["workspace", "global", "default", "unknown"] = "unknown"


class InstallSkillRequest(BaseModel):
    """Install a Marketplace skill.

    Reviewed skills are addressed by ``skill_id`` and installed at their
    approved revision, verified byte for byte; ``source``/``item_id`` address
    other catalog entries.
    """

    skill_id: str | None = None
    # Reviewed skills only: replace a same-named folder no skill owns in
    # skills.lock.json (e.g. installed before reviewed installs). Confirmed by the user.
    replace_unowned: bool = False
    source: Literal["yaml", "aif", "community"] | None = None
    item_id: str | None = None
    display_name: str
    workspace_id: str | None = None
    workspace_root: str | None = None
    target: Literal["workspace", "global"] = "workspace"


class InstallSkillResponse(BaseModel):
    ok: bool
    installed_path: str
    files: list[str]
