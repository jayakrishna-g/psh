"""An ACP agent's own session settings (model, mode, effort) as Cairnly presents them.

Agents advertise these in ``session/new`` and ``session/load`` as
``configOptions``; older ones offer only ``modes``. The composer shows each
select, the chat stores the user's picks in
``composer_preferences.harness_options`` (option id to value), and every turn
re-applies them to the live session (``session/set_config_option``), so a pick
made mid-chat takes effect on the next turn, as in T3 Code.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any, Literal

from pydantic import BaseModel

# The synthetic option standing in for ``modes`` when an agent advertises
# modes but no ``mode`` config option; it is set with ``session/set_mode``.
SESSION_MODE_OPTION_ID = "_session_mode"


class HarnessChoice(BaseModel):
    value: str
    name: str
    description: str | None = None
    group: str | None = None
    # The agent's own default among the choices (a model's usual reasoning level).
    is_default: bool = False


# Reasoning levels by the names T3 Code gives them, least first.
EFFORT_LEVELS = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")
_EFFORT_NAMES = {"xhigh": "Extra High"}


def effort_choices(
    levels: list[str], default: str | None, descriptions: dict[str, str] | None = None
) -> list[HarnessChoice]:
    """A model's reasoning levels, least first, named as T3 Code names them, its default marked."""
    ordered = sorted(
        levels,
        key=lambda level: (
            EFFORT_LEVELS.index(level) if level in EFFORT_LEVELS else len(EFFORT_LEVELS)
        ),
    )
    return [
        HarnessChoice(
            value=level,
            name=_EFFORT_NAMES.get(level, level.capitalize()),
            description=(descriptions or {}).get(level),
            is_default=level == default,
        )
        for level in ordered
    ]


class HarnessOption(BaseModel):
    id: str
    name: str
    category: str | None = None
    description: str | None = None
    type: Literal["select", "boolean"] = "select"
    current_value: str | bool
    choices: list[HarnessChoice] = []

    def accepts(self, value: object) -> bool:
        if self.type == "boolean":
            return isinstance(value, bool)
        return isinstance(value, str) and any(choice.value == value for choice in self.choices)


def _choices(raw: Iterable[Mapping[str, Any]]) -> list[HarnessChoice]:
    choices = []
    for item in raw:
        if isinstance(item.get("options"), list):
            choices.extend(
                HarnessChoice(
                    value=option["value"],
                    name=option.get("name") or option["value"],
                    description=option.get("description"),
                    group=item.get("name") or item.get("group"),
                )
                for option in item["options"]
            )
        elif isinstance(item.get("value"), str):
            choices.append(
                HarnessChoice(
                    value=item["value"],
                    name=item.get("name") or item["value"],
                    description=item.get("description"),
                )
            )
    return choices


def harness_options(setup: BaseModel | Mapping[str, Any] | None) -> list[HarnessOption]:
    """The settings a session response (or config update) advertises."""
    if setup is None:
        return []
    raw = (
        setup.model_dump(mode="json", by_alias=True, exclude_none=True)
        if isinstance(setup, BaseModel)
        else dict(setup)
    )
    options = []
    for item in raw.get("configOptions") or []:
        kind = item.get("type")
        if kind not in {"select", "boolean"} or "currentValue" not in item:
            continue
        options.append(
            HarnessOption(
                id=item["id"],
                name=item.get("name") or item["id"],
                category=item.get("category"),
                description=item.get("description"),
                type=kind,
                current_value=item["currentValue"],
                choices=_choices(item.get("options") or []) if kind == "select" else [],
            )
        )
    modes = raw.get("modes")
    if modes and not any(option.category == "mode" for option in options):
        options.append(
            HarnessOption(
                id=SESSION_MODE_OPTION_ID,
                name="Mode",
                category="mode",
                current_value=modes.get("currentModeId", ""),
                choices=_choices(
                    {"value": mode["id"], **mode} for mode in modes.get("availableModes") or []
                ),
            )
        )
    return options


class HarnessCommand(BaseModel):
    """A slash command the agent offers (its own commands and skills)."""

    name: str
    description: str = ""
    # What to type after the name, when the command takes input.
    hint: str | None = None


def harness_commands(update: BaseModel) -> list[HarnessCommand]:
    """The commands an ``available_commands_update`` lists."""
    raw = update.model_dump(mode="json", by_alias=True, exclude_none=True)
    commands = []
    for item in raw.get("availableCommands") or []:
        name = item.get("name")
        if not isinstance(name, str) or not name:
            continue
        hint = (
            (item.get("input") or {}).get("hint") if isinstance(item.get("input"), dict) else None
        )
        commands.append(
            HarnessCommand(name=name, description=item.get("description") or "", hint=hint)
        )
    return commands


# An agent's planning mode, by value or name: Claude's and Qoder's ``plan``,
# Kilo's and Roo's ``architect``.
_PLAN_MODES = frozenset({"plan", "planning", "architect"})


def mode_option(options: list[HarnessOption]) -> HarnessOption | None:
    """The agent's mode select, if it has one."""
    return next(
        (option for option in options if option.category == "mode" and option.type == "select"),
        None,
    )


def is_plan_mode(option: HarnessOption, value: object) -> bool:
    choice = next((choice for choice in option.choices if choice.value == value), None)
    return choice is not None and (
        choice.value.lower() in _PLAN_MODES or choice.name.lower() in _PLAN_MODES
    )


def plan_mode(options: list[HarnessOption]) -> tuple[HarnessOption, str] | None:
    """The agent's mode select and its planning choice, when it has both."""
    option = mode_option(options)
    if option is None:
        return None
    value = next((c.value for c in option.choices if is_plan_mode(option, c.value)), None)
    return (option, value) if value is not None else None


def with_current_mode(options: list[HarnessOption], mode_id: str) -> list[HarnessOption]:
    """Options after a ``current_mode_update`` notification."""
    return [
        option.model_copy(update={"current_value": mode_id})
        if option.id == SESSION_MODE_OPTION_ID
        else option
        for option in options
    ]


def pending_changes(
    options: list[HarnessOption], wanted: Mapping[str, str | bool]
) -> list[tuple[HarnessOption, str | bool]]:
    """The picks to send: advertised, accepted, and not already current.

    A pick the agent no longer offers (a model retired since it was chosen) is
    skipped, so the session keeps the agent's own choice instead of failing.
    """
    by_id = {option.id: option for option in options}
    changes = []
    for option_id, value in wanted.items():
        option = by_id.get(option_id)
        if option is None or not option.accepts(value) or option.current_value == value:
            continue
        changes.append((option, value))
    return changes
