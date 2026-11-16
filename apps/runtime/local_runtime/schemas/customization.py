"""User-level agent customization API contracts."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

CustomizationTone = Literal["default", "concise", "friendly", "professional"]

MAX_CUSTOM_INSTRUCTIONS_CHARS = 8_000


class CustomizationSettings(BaseModel):
    """Customization persisted in the current user-scoped runtime data root."""

    model_config = ConfigDict(extra="forbid")

    tone: CustomizationTone = "default"
    custom_instructions: str = Field(
        default="",
        max_length=MAX_CUSTOM_INSTRUCTIONS_CHARS,
    )


class UpdateCustomizationRequest(CustomizationSettings):
    """Complete replacement payload for user customization."""


__all__ = [
    "CustomizationSettings",
    "CustomizationTone",
    "MAX_CUSTOM_INSTRUCTIONS_CHARS",
    "UpdateCustomizationRequest",
]
