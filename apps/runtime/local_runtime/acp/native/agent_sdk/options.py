"""The composer settings every Agent SDK agent offers: its mode and its model.

Presented as :class:`~local_runtime.acp.options.HarnessOption` so the composer
draws them as any agent's. The mode is the agent's permission mode (Claude
Code's, which Qoder keeps); its ``plan`` choice is what Cairnly's Plan mode maps
onto. The models are the ones the agent reports when it starts
(``get_server_info()["models"]``). Both change on the live session.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from local_runtime.acp.options import HarnessChoice, HarnessOption

MODE_OPTION = "mode"
MODEL_OPTION = "model"
# The agent's own "ask first" mode, and its Auto mode, where its classifier
# approves what is safe. A chat starts in Auto, as a Cairnly chat starts in Cairnly's.
ASK_MODE = "default"
DEFAULT_MODE = "auto"
PLAN_MODE = "plan"
BYPASS_MODE = "bypassPermissions"
# The mode each way of accepting a plan carries on in.
ACCEPT_MODES = {"edit": ASK_MODE, "auto": DEFAULT_MODE, "dangerous-edit": BYPASS_MODE}

MODES = (
    HarnessChoice(
        value=ASK_MODE, name="Ask for approval", description="Asks before edits and commands"
    ),
    HarnessChoice(
        value=DEFAULT_MODE,
        name="Auto",
        description="Its own reviewer approves safe actions and asks about the rest",
    ),
    HarnessChoice(
        value="acceptEdits", name="Accept edits", description="Edits files without asking"
    ),
    HarnessChoice(value=PLAN_MODE, name="Plan", description="Reads and plans; changes nothing"),
    HarnessChoice(value=BYPASS_MODE, name="Bypass permissions", description="Never asks"),
)


def pick(picks: Mapping[str, str | bool], option: str, allowed: set[str]) -> str | None:
    value = picks.get(option)
    return value if isinstance(value, str) and value in allowed else None


def mode_option(picks: Mapping[str, str | bool], current_mode: str | None) -> HarnessOption:
    modes = {choice.value for choice in MODES}
    return HarnessOption(
        id=MODE_OPTION,
        name="Mode",
        category="mode",
        current_value=pick(picks, MODE_OPTION, modes)
        # A mode the user set as the agent's own default stays; its plain
        # "ask first" start does not, so the chat starts in Auto, and Plan
        # lasts only while Cairnly's Plan mode asks for it.
        or (current_mode if current_mode in modes - {ASK_MODE, PLAN_MODE} else DEFAULT_MODE),
        choices=list(MODES),
    )


def _named_default(models: list[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    """The agent's "Default (recommended)" model named as the model it is.

    Claude Code describes it as "Opus 5.5 · Best for everyday, complex tasks":
    the picker shows "Opus 5.5" (recommended), and the same model listed again
    under its own name is left out.
    """
    for model in models:
        name = str(model.get("displayName") or "")
        lead, dot, rest = str(model.get("description") or "").partition(" · ")
        if model.get("value") == "default" and name.startswith("Default") and dot and lead:
            named = {**model, "displayName": lead, "description": f"Recommended · {rest}"}
            return [
                named if other is model else other
                for other in models
                if other is model or str(other.get("displayName") or "") != lead
            ]
    return models


def model_option(
    models: Sequence[Mapping[str, Any]], picks: Mapping[str, str | bool]
) -> tuple[HarnessOption, Mapping[str, Any]] | None:
    """The model picker and the model picked, or None when the agent reports none."""
    shown = _named_default(
        [model for model in models if isinstance(model, Mapping) and model.get("value")]
    )
    if not shown:
        return None
    values = {str(model["value"]) for model in shown}
    chosen_value = pick(picks, MODEL_OPTION, values) or str(shown[0]["value"])
    option = HarnessOption(
        id=MODEL_OPTION,
        name="Model",
        category="model",
        current_value=chosen_value,
        choices=[
            HarnessChoice(
                value=str(model["value"]),
                name=str(model.get("displayName") or model["value"]),
                description=model.get("description") or None,
            )
            for model in shown
        ],
    )
    return option, next(model for model in shown if str(model["value"]) == chosen_value)


def current(options: Sequence[HarnessOption], option_id: str) -> str | bool | None:
    return next((option.current_value for option in options if option.id == option_id), None)


def session_settings(options: Sequence[HarnessOption]) -> dict[str, Any]:
    """The model and permission mode a session starts with, for the current picks."""
    settings: dict[str, Any] = {}
    model = current(options, MODEL_OPTION)
    if isinstance(model, str):
        settings["model"] = model
    mode = current(options, MODE_OPTION)
    settings["permission_mode"] = mode if isinstance(mode, str) else DEFAULT_MODE
    return settings
