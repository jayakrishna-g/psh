"""Claude's settings in the composer: mode, model, effort and Fast mode.

Mode and model are every Agent SDK agent's (:mod:`..agent_sdk.options`).
Which models offer effort levels and Fast mode comes from what Claude Code
reports when it starts. Effort and Fast mode are launch settings, so a change
restarts the session on the same conversation (as T3 Code passes them).
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Any

from local_runtime.acp.native.agent_sdk.options import (
    current,
    mode_option,
    model_option,
    pick,
    session_settings,
)
from local_runtime.acp.options import HarnessOption, effort_choices

EFFORT_OPTION = "effort"
FAST_OPTION = "fast"


def claude_options(
    models: Sequence[Mapping[str, Any]],
    picks: Mapping[str, str | bool],
    *,
    current_mode: str | None = None,
) -> list[HarnessOption]:
    options = [mode_option(picks, current_mode)]
    picked = model_option(models, picks)
    if picked is None:
        return options
    option, chosen = picked
    options.append(option)
    levels = [str(level) for level in chosen.get("supportedEffortLevels") or []]
    if chosen.get("supportsEffort") and levels:
        default = "high" if "high" in levels else levels[0]
        options.append(
            HarnessOption(
                id=EFFORT_OPTION,
                name="Reasoning",
                category="thought_level",
                current_value=pick(picks, EFFORT_OPTION, set(levels)) or default,
                choices=effort_choices(levels, default),
            )
        )
    if chosen.get("supportsFastMode"):
        on = picks.get(FAST_OPTION)
        options.append(
            HarnessOption(
                id=FAST_OPTION,
                name="Fast mode",
                description="Faster output from the same model, at a higher rate",
                type="boolean",
                current_value=on if isinstance(on, bool) else False,
            )
        )
    return options


def launch_settings(options: Sequence[HarnessOption]) -> dict[str, Any]:
    """What a session starts with: ``ClaudeAgentOptions`` fields for the current picks."""
    settings = session_settings(options)
    effort = current(options, EFFORT_OPTION)
    if isinstance(effort, str):
        settings["effort"] = effort
    # Newer models omit their thinking (a signature only) unless summaries are
    # asked for, as T3 Code asks: the reasoning then streams as Cairnly's thoughts.
    settings["thinking"] = {"type": "adaptive", "display": "summarized"}
    flags: dict[str, Any] = {"showThinkingSummaries": True}
    fast = current(options, FAST_OPTION)
    if isinstance(fast, bool):
        # Claude Code's flag settings, as T3 Code passes Fast mode.
        flags["fastMode"] = fast
    settings["settings"] = json.dumps(flags)
    return settings
