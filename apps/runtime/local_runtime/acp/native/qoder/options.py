"""Qoder's settings in the composer: its mode, the models the account has turned on, effort.

Mode and model change on the live session (:mod:`..agent_sdk.options`). A
thinking model lists its efforts in its catalog entry (``thinking_config``);
the chosen one goes with each request through the SDK's ``resolve_model``
hook, so changing it needs no restart. Qoder reports no Fast mode; its own
tiers (Auto, Ultimate, Fast, Efficient) are models.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from local_runtime.acp.native.agent_sdk.options import mode_option, model_option, pick
from local_runtime.acp.options import HarnessOption, effort_choices

EFFORT_OPTION = "effort"
# Qoder's effort names, least first; any it adds go after them.


def enabled_models(models: Sequence[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    return [
        model for model in models if isinstance(model, Mapping) and model.get("isEnabled", True)
    ]


def qoder_options(
    models: Sequence[Mapping[str, Any]],
    picks: Mapping[str, str | bool],
    *,
    current_mode: str | None = None,
) -> list[HarnessOption]:
    options = [mode_option(picks, current_mode)]
    picked = model_option(enabled_models(models), picks)
    if picked is None:
        return options
    option, chosen = picked
    options.append(option)
    if (effort := effort_option(chosen, picks)) is not None:
        options.append(effort)
    return options


def effort_option(
    model: Mapping[str, Any], picks: Mapping[str, str | bool]
) -> HarnessOption | None:
    """How hard a thinking model thinks: the efforts its catalog entry lists."""
    enabled = (model.get("thinking_config") or {}).get("enabled")
    efforts = enabled.get("efforts") if isinstance(enabled, Mapping) else None
    if not isinstance(efforts, Mapping) or not efforts:
        return None
    levels = [str(level) for level in efforts]
    default = next(
        (
            level
            for level in levels
            if isinstance(efforts[level], Mapping) and efforts[level].get("is_default")
        ),
        "high" if "high" in levels else levels[0],
    )
    return HarnessOption(
        id=EFFORT_OPTION,
        name="Reasoning",
        category="thought_level",
        current_value=pick(picks, EFFORT_OPTION, set(levels)) or default,
        choices=effort_choices(levels, default),
    )


def context_window(models: Sequence[Mapping[str, Any]], model: object) -> int:
    """The context window Qoder gives a model by default (the one it reports usage against)."""
    chosen = next(
        (entry for entry in models if isinstance(entry, Mapping) and entry.get("value") == model),
        None,
    )
    window = (chosen or {}).get("defaultContextWindow") or (chosen or {}).get("maxInputTokens")
    return int(window) if isinstance(window, int | float) else 0
