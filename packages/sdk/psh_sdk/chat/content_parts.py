"""Typed content-part models shared by chat persistence backends."""

from __future__ import annotations

import json
from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator

from .scratchpad import (
    ExternalContentTarget,
    LocalContentTarget,
    LocalPathTarget,
    ScratchReference,
)


class TextPart(BaseModel):
    """Plain text content part."""

    type: Literal["text"] = "text"
    text: str = Field(default="")
    order: int | float = Field(default=0)


class ReasoningPart(BaseModel):
    """Reasoning content part."""

    type: Literal["reasoning"] = "reasoning"
    text: str = Field(default="")
    order: int | float = Field(default=0)


class ToolCallPart(BaseModel):
    """Tool-call content part."""

    type: Literal["tool-call"] = "tool-call"
    toolCallId: str = Field(default="")
    toolName: str = Field(default="")
    args: str = Field(default="")
    state: str | None = None
    order: int | float = Field(default=0)
    context_policy: str | None = None
    context_summary: str | None = None
    artifact_meta: dict[str, Any] | None = None

    @model_validator(mode="before")
    @classmethod
    def _coerce_args_to_string(cls, values: dict[str, Any]) -> dict[str, Any]:
        args = values.get("args")
        if isinstance(args, dict | list):
            values["args"] = json.dumps(args)
        elif args is None:
            values["args"] = ""
        else:
            values["args"] = str(args)
        return values


class ToolResultPart(BaseModel):
    """Tool-result content part."""

    type: Literal["tool-result"] = "tool-result"
    toolCallId: str = Field(default="")
    result: Any = Field(default="")
    order: int | float = Field(default=0)
    shell_id: str | None = None


class ImagePart(BaseModel):
    """User-uploaded image attachment."""

    type: Literal["image"] = "image"
    url: str = Field(default="")
    media_type: str = Field(default="image/jpeg")
    file_name: str = Field(default="")
    file_size: int = Field(default=0)
    order: int | float = Field(default=0)


LocalScratchTarget = LocalContentTarget
ExternalScratchTarget = ExternalContentTarget
LocalPathScratchTarget = LocalPathTarget


class ScratchRefPart(ScratchReference):
    """A typed, durable reference rendered as a Scratchpad chip."""

    order: int | float = Field(default=0)


ContentPart = TextPart | ReasoningPart | ToolCallPart | ToolResultPart | ImagePart | ScratchRefPart


def normalize_content_parts(parts: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    """Validate and normalize persisted content parts."""
    if not parts:
        return []

    normalized: list[dict[str, Any]] = []
    for raw in parts:
        if not isinstance(raw, dict):
            continue
        part_type = raw.get("type")
        try:
            if part_type == "text":
                normalized.append(TextPart.model_validate(raw).model_dump(mode="python"))
            elif part_type == "reasoning":
                normalized.append(ReasoningPart.model_validate(raw).model_dump(mode="python"))
            elif part_type == "tool-call":
                normalized.append(ToolCallPart.model_validate(raw).model_dump(mode="python"))
            elif part_type == "tool-result":
                normalized.append(ToolResultPart.model_validate(raw).model_dump(mode="python"))
            elif part_type == "image":
                normalized.append(ImagePart.model_validate(raw).model_dump(mode="python"))
            elif part_type == "scratch_ref":
                normalized.append(ScratchRefPart.model_validate(raw).model_dump(mode="python"))
        except Exception:
            continue

    normalized.sort(key=lambda entry: entry.get("order", 0))
    return normalized
