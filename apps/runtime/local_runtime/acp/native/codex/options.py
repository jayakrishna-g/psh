"""Codex's settings in the composer: mode, model and reasoning effort.

They are presented as :class:`~local_runtime.acp.options.HarnessOption` so the
composer's mode and model pickers draw them as they draw any agent's, and
the chat stores the picks in ``harness_options``. Codex takes them per turn
(``turn/start``): the model and effort directly, the mode as its approval
policy, approval reviewer and sandbox. The modes mirror Cairnly's own: asking the
user (in Cairnly's approval sheet, whatever ``approvals_reviewer`` the user's Codex
config names), Codex's auto reviewer, Plan, and full access. A ``plan`` mode
makes Cairnly's Plan mode map onto it.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from local_runtime.acp.options import HarnessChoice, HarnessOption, effort_choices

MODE_OPTION = "mode"
MODEL_OPTION = "model"
EFFORT_OPTION = "reasoning_effort"
# A model's faster service tier (Codex's ``priority``, named "Fast"): a switch,
# or a pick among tiers when a model offers more than one.
FAST_OPTION = "fast"
TIER_OPTION = "service_tier"
STANDARD_TIER = "default"

DEFAULT_MODE = "default"
# Codex's auto reviewer: what a chat starts in, as a Cairnly chat starts in Auto.
AUTO_MODE = "auto-review"
# The mode each way of accepting a plan carries on in.
ACCEPT_MODES = {"edit": DEFAULT_MODE, "auto": AUTO_MODE, "dangerous-edit": "full-access"}
# Mode → (approval policy, approvals reviewer, sandbox policy) for ``turn/start``.
_MODE_POLICIES: dict[str, tuple[str, str, dict[str, Any]]] = {
    DEFAULT_MODE: ("on-request", "user", {"type": "workspaceWrite"}),
    AUTO_MODE: ("on-request", "auto_review", {"type": "workspaceWrite"}),
    "plan": ("on-request", "user", {"type": "readOnly"}),
    "full-access": ("never", "user", {"type": "dangerFullAccess"}),
}
_MODES = (
    HarnessChoice(
        value=DEFAULT_MODE,
        name="Ask for approval",
        description="Works in this folder; asks you before going outside it",
    ),
    HarnessChoice(
        value=AUTO_MODE,
        name="Auto",
        description="Codex's reviewer approves or refuses what would need asking",
    ),
    HarnessChoice(value="plan", name="Plan", description="Reads and plans; changes nothing"),
    HarnessChoice(
        value="full-access",
        name="Full access",
        description="No sandbox and no approvals",
    ),
)


def visible_models(models: Sequence[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    return [model for model in models if not model.get("hidden") and model.get("id")]


def default_model(models: Sequence[Mapping[str, Any]]) -> Mapping[str, Any] | None:
    shown = visible_models(models)
    return next((model for model in shown if model.get("isDefault")), shown[0] if shown else None)


def codex_options(
    models: Sequence[Mapping[str, Any]],
    picks: Mapping[str, str | bool],
    *,
    current_model: str | None = None,
) -> list[HarnessOption]:
    """Mode, model and (for the chosen model) effort and speed, with the chat's picks current."""
    options = [
        HarnessOption(
            id=MODE_OPTION,
            name="Mode",
            category="mode",
            current_value=_pick(picks, MODE_OPTION, {c.value for c in _MODES}) or AUTO_MODE,
            choices=list(_MODES),
        )
    ]
    shown = visible_models(models)
    if not shown:
        return options
    ids = {str(model["id"]) for model in shown}
    fallback = default_model(models)
    chosen_id = (
        _pick(picks, MODEL_OPTION, ids)
        or (current_model if current_model in ids else None)
        or str(fallback["id"] if fallback else shown[0]["id"])
    )
    options.append(
        HarnessOption(
            id=MODEL_OPTION,
            name="Model",
            category="model",
            current_value=chosen_id,
            choices=[
                HarnessChoice(
                    value=str(model["id"]),
                    name=str(model.get("displayName") or model["id"]),
                    description=model.get("description") or None,
                )
                for model in shown
            ],
        )
    )
    chosen = next(model for model in shown if str(model["id"]) == chosen_id)
    efforts = [
        effort
        for effort in chosen.get("supportedReasoningEfforts") or []
        if isinstance(effort, Mapping) and effort.get("reasoningEffort")
    ]
    if efforts:
        values = [str(effort["reasoningEffort"]) for effort in efforts]
        default = str(chosen.get("defaultReasoningEffort") or "")
        default = default if default in values else sorted(values)[0]
        options.append(
            HarnessOption(
                id=EFFORT_OPTION,
                name="Reasoning",
                category="thought_level",
                current_value=_pick(picks, EFFORT_OPTION, set(values)) or default,
                choices=effort_choices(
                    values,
                    default,
                    {
                        str(effort["reasoningEffort"]): str(effort["description"])
                        for effort in efforts
                        if effort.get("description")
                    },
                ),
            )
        )
    options.extend(_speed_options(chosen, picks))
    return options


def _speed_options(
    model: Mapping[str, Any], picks: Mapping[str, str | bool]
) -> list[HarnessOption]:
    tiers = [
        tier
        for tier in model.get("serviceTiers") or []
        if isinstance(tier, Mapping) and tier.get("id") and tier.get("id") != STANDARD_TIER
    ]
    if not tiers:
        return []
    if len(tiers) == 1:
        tier = tiers[0]
        name = str(tier.get("name") or tier["id"])
        on = picks.get(FAST_OPTION)
        return [
            HarnessOption(
                id=FAST_OPTION,
                name=f"{name} mode",
                description=tier.get("description") or None,
                type="boolean",
                current_value=on
                if isinstance(on, bool)
                else model.get("defaultServiceTier") == tier["id"],
                # The tier the switch turns on.
                choices=[HarnessChoice(value=str(tier["id"]), name=name)],
            )
        ]
    values = {STANDARD_TIER, *(str(tier["id"]) for tier in tiers)}
    default = str(model.get("defaultServiceTier") or STANDARD_TIER)
    return [
        HarnessOption(
            id=TIER_OPTION,
            name="Speed",
            current_value=_pick(picks, TIER_OPTION, values)
            or (default if default in values else STANDARD_TIER),
            choices=[
                HarnessChoice(value=STANDARD_TIER, name="Standard"),
                *(
                    HarnessChoice(
                        value=str(tier["id"]),
                        name=str(tier.get("name") or tier["id"]),
                        description=tier.get("description") or None,
                    )
                    for tier in tiers
                ),
            ],
        )
    ]


def _pick(picks: Mapping[str, str | bool], option: str, allowed: set[str]) -> str | None:
    value = picks.get(option)
    return value if isinstance(value, str) and value in allowed else None


def turn_settings(options: Sequence[HarnessOption]) -> dict[str, Any]:
    """``turn/start`` parameters for the options' current values."""
    current = {option.id: option.current_value for option in options}
    mode = str(current.get(MODE_OPTION) or DEFAULT_MODE)
    approval, reviewer, sandbox = _MODE_POLICIES.get(mode, _MODE_POLICIES[DEFAULT_MODE])
    settings: dict[str, Any] = {
        "approvalPolicy": approval,
        "approvalsReviewer": reviewer,
        "sandboxPolicy": sandbox,
        # Its reasoning in full, as T3 Code asks: it streams as Cairnly's thoughts.
        "summary": "detailed",
    }
    if isinstance(current.get(MODEL_OPTION), str):
        settings["model"] = current[MODEL_OPTION]
    if isinstance(current.get(EFFORT_OPTION), str):
        settings["effort"] = current[EFFORT_OPTION]
    if "model" in settings:
        # Codex's own Plan mode, whose plan Cairnly shows in its plan card; sent on
        # every turn so leaving Plan mode ends it.
        settings["collaborationMode"] = {
            "mode": "plan" if mode == "plan" else "default",
            "settings": {
                "model": settings["model"],
                **({"reasoning_effort": settings["effort"]} if "effort" in settings else {}),
            },
        }
    # Per turn, so it never changes the thread's own tier.
    for option in options:
        if option.id == FAST_OPTION and option.choices:
            fast = option.current_value is True
            settings["serviceTierForTurn"] = option.choices[0].value if fast else STANDARD_TIER
        elif option.id == TIER_OPTION and isinstance(option.current_value, str):
            settings["serviceTierForTurn"] = option.current_value
    return settings
