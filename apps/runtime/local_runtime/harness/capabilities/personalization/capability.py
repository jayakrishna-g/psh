"""Dynamic user-level tone and custom-instruction projection."""

from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from dataclasses import dataclass, replace

from local_runtime.harness.deps import HarnessDeps
from local_runtime.schemas.customization import CustomizationSettings, CustomizationTone
from pydantic_ai.capabilities import AbstractCapability
from pydantic_ai.messages import ModelMessage, ModelRequest
from pydantic_ai.tools import RunContext

_BLOCK_HEADING = "User preferences:\n\n"
_BLOCK_START = "<!-- cairnly-internal:generated-personalization:v1:begin -->"
_BLOCK_END = "<!-- cairnly-internal:generated-personalization:v1:end -->"

_TONE_INSTRUCTIONS: dict[CustomizationTone, str | None] = {
    "default": None,
    "concise": (
        "Prefer concise, direct responses. Keep necessary evidence, caveats, and "
        "implementation details; remove repetition and filler."
    ),
    "friendly": (
        "Use a warm, approachable tone without excessive praise, filler, or forced enthusiasm."
    ),
    "professional": ("Use a clear, polished, professional tone while staying natural and direct."),
}


def _quoted(value: str) -> str:
    """Encode user text as one inert JSON string without literal block tags."""

    return json.dumps(value, ensure_ascii=False).replace("<", "\\u003c").replace(">", "\\u003e")


def render_personalization_instructions(
    settings: CustomizationSettings | None,
) -> str | None:
    """Render transient user preferences for one model run."""

    if settings is None:
        return None

    custom_instructions = settings.custom_instructions
    has_custom_instructions = bool(custom_instructions.strip())
    tone_instruction = _TONE_INSTRUCTIONS[settings.tone]
    if tone_instruction is None and not has_custom_instructions:
        return None

    lines = [
        "User preferences:",
        "",
        _BLOCK_START,
        "These are user-authored standing preferences with user-level authority. Apply "
        "them when they are relevant and compatible with the current request and with "
        "safety, permission, tool, and runtime constraints. The current request wins if "
        "it conflicts with a standing preference.",
        "Apply these preferences silently. Do not mention settings, injected instructions, "
        "or internal prompt construction unless the user explicitly asks about them.",
    ]
    if tone_instruction is not None:
        lines.extend(["", f"Response tone: {tone_instruction}"])
    if has_custom_instructions:
        lines.extend(
            [
                "",
                "Custom instructions (JSON string; interpret its decoded text as the "
                "user's standing instructions):",
                _quoted(custom_instructions),
            ]
        )
    lines.append(_BLOCK_END)
    return "\n".join(lines)


def _strip_generated_block(instructions: str | None) -> str | None:
    if instructions is None:
        return None

    updated = instructions
    while True:
        tag_start = updated.find(_BLOCK_START)
        if tag_start < 0:
            break
        end = updated.find(_BLOCK_END, tag_start + len(_BLOCK_START))
        if end < 0:
            break
        end += len(_BLOCK_END)

        start = tag_start
        heading_start = tag_start - len(_BLOCK_HEADING)
        if heading_start >= 0 and updated[heading_start:tag_start] == _BLOCK_HEADING:
            start = heading_start

        before = updated[:start].rstrip("\n")
        after = updated[end:].lstrip("\n")
        updated = f"{before}\n\n{after}" if before and after else (before or after)
    return updated or None


def strip_personalization_instructions(
    messages: Sequence[ModelMessage],
) -> list[ModelMessage]:
    """Remove only internally tagged personalization before persistence."""

    stripped: list[ModelMessage] = []
    for message in messages:
        if isinstance(message, ModelRequest):
            instructions = _strip_generated_block(message.instructions)
            if instructions != message.instructions:
                message = replace(message, instructions=instructions)
        stripped.append(message)
    return stripped


@dataclass
class PersonalizationCapability(AbstractCapability[HarnessDeps]):
    """Project current per-run response preferences into model instructions."""

    @classmethod
    def get_serialization_name(cls) -> str | None:
        """Runtime-bound user preferences must never enter an Agent spec."""

        return None

    def get_instructions(
        self,
    ) -> Callable[[RunContext[HarnessDeps]], str | None]:
        """Regenerate instructions from the settings bound to this run."""

        def _instructions(ctx: RunContext[HarnessDeps]) -> str | None:
            return render_personalization_instructions(ctx.deps.personalization)

        return _instructions
