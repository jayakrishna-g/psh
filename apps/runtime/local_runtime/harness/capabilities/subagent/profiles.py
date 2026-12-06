"""Load workspace-authored Markdown subagent profiles as data, never code."""

from __future__ import annotations

import logging
import re
from pathlib import Path

import yaml
from local_runtime.harness.capabilities.image import ImageModelFactory
from local_runtime.harness.capabilities.subagent.artifact_reviewer import ARTIFACT_REVIEWER
from local_runtime.harness.capabilities.subagent.provider import build_general_purpose_subagent
from pydantic_ai.models import Model
from subagents_pydantic_ai.types import SubAgentConfig

logger = logging.getLogger(__name__)
_FRONTMATTER = re.compile(r"\A---\s*\n(.*?)\n---\s*\n(.*)\Z", re.DOTALL)
_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}\Z")
_MAX_PROFILE_BYTES = 128 * 1024


def load_workspace_subagents(
    workspace_root: Path | None,
    *,
    subagent_model: str | Model | None,
    context_window: int | None,
    compact_threshold: float,
    supports_image_input: bool = False,
    image_model_factory: ImageModelFactory | None = None,
) -> list[SubAgentConfig]:
    """Read direct .agent.md children, isolating invalid profiles from valid ones.

    The filename is the default delegation identifier; optional id overrides it.
    name is a display label. Model/tool/permission overrides are not supported.
    """
    if workspace_root is None:
        return []
    root = workspace_root.resolve()
    directory = root / ".cairnly" / "agents"
    configs: list[SubAgentConfig] = []
    seen = {"general-purpose", ARTIFACT_REVIEWER}
    try:
        if not directory.resolve().is_relative_to(root):
            return []
        paths = sorted(directory.glob("*.agent.md"))
    except (OSError, RuntimeError):
        logger.warning("Unable to discover subagent profiles in %s", directory)
        return []
    for path in paths:
        try:
            if not path.resolve().is_relative_to(directory.resolve()):
                raise ValueError("profile points outside the agents directory")
            if not path.is_file():
                raise ValueError("profile must be a regular file")
            with path.open("rb") as handle:
                content = handle.read(_MAX_PROFILE_BYTES + 1)
            if len(content) > _MAX_PROFILE_BYTES:
                raise ValueError("profile exceeds 128 KiB")
            text = content.decode("utf-8-sig").replace("\r\n", "\n")
            match = _FRONTMATTER.fullmatch(text)
            if match is None:
                raise ValueError("expected frontmatter and a Markdown instruction body")
            metadata = yaml.safe_load(match[1])
            if not isinstance(metadata, dict):
                raise ValueError("frontmatter must be a mapping")
            unknown = set(metadata) - {"id", "name", "description", "enabled"}
            if unknown:
                raise ValueError("unsupported frontmatter fields")
            enabled = metadata.get("enabled", True)
            if not isinstance(enabled, bool):
                raise ValueError("enabled must be true or false")
            if not enabled:
                continue
            identifier = metadata.get("id", path.name.removesuffix(".agent.md"))
            if not isinstance(identifier, str) or not _IDENTIFIER.fullmatch(identifier):
                raise ValueError("id must contain 1-64 letters, digits, underscores or hyphens")
            if identifier.casefold() in seen:
                raise ValueError("duplicate or reserved subagent id")
            description = metadata.get("description")
            label = metadata.get("name", identifier)
            if not isinstance(description, str) or not description.strip():
                raise ValueError("description must be a nonempty string")
            if not isinstance(label, str) or not label.strip():
                raise ValueError("name must be a nonempty string")
            instructions = match[2].strip()
            if not instructions:
                raise ValueError("instruction body must not be empty")
            config = build_general_purpose_subagent(
                subagent_model=subagent_model,
                context_window=context_window,
                compact_threshold=compact_threshold,
                supports_image_input=supports_image_input,
                image_model_factory=image_model_factory,
            )
            config.update(
                name=identifier,
                description=f"{label.strip()}: {description.strip()}",
                instructions=f"{config['instructions']}\n\n{instructions}",
            )
            configs.append(config)
            seen.add(identifier.casefold())
        except (OSError, RuntimeError, UnicodeError, ValueError, yaml.YAMLError) as exc:
            logger.warning("Skipping subagent profile %s: %s", path, exc)
    return configs
