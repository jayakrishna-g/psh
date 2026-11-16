"""Elicitation DTOs exchanged between runtime tools and clients.

These models are local to the agent tool elicitation path. Tools use them to
pause a turn, ask the user for structured input, and resume when the client
responds.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator


class ElicitationRequest(BaseModel):
    """Emitted when an MCP server requests user input mid-tool-call."""

    elicitation_id: str = Field(description="Unique identifier for this elicitation request.")
    server_alias: str = Field(description="Alias of the MCP server that triggered the elicitation.")
    mode: Literal["form", "url"] = Field(
        default="form",
        description="Elicitation mode: 'form' for in-band form, 'url' for external URL.",
    )
    message: str = Field(description="Human-readable message describing what is being requested.")
    requested_schema: dict[str, Any] | None = Field(
        default=None,
        description="JSON Schema defining expected form response (form mode only).",
    )
    url: str | None = Field(
        default=None,
        description="URL the user should navigate to (url mode only).",
    )


class ElicitationResponse(BaseModel):
    """Client sends this back to resolve a pending elicitation."""

    elicitation_id: str = Field(description="Must match the elicitation_id from the request.")
    action: Literal["accept", "decline", "cancel"] = Field(
        default="accept",
        description=(
            "'accept': user submitted form / approved. "
            "'decline': user explicitly rejected. "
            "'cancel': user dismissed without choosing."
        ),
    )
    content: dict[str, str | int | float | bool | list[str] | None] | None = Field(
        default=None,
        description="Form data matching requested_schema (only when action='accept' in form mode).",
    )


class Question(BaseModel):
    """A single clarifying question presented to the user."""

    # Asking a question is read-only, so the cost of being strict here is all
    # downside: a shape the model got slightly wrong raises ValidationError,
    # pydantic-ai counts it against `ask_user_question`'s retry budget, and
    # three of them end the turn with "exceeded max retries count of 3" -- the
    # user sees the run die rather than get asked anything. That is #293. So
    # accept the shapes models actually produce and normalise them.
    @model_validator(mode="before")
    @classmethod
    def _accept_loose_shapes(cls, value: Any) -> Any:
        if isinstance(value, str):
            # `questions: ["Pick one"]` -- the most common one by far.
            return {"question": value}
        if not isinstance(value, dict):
            return value
        data = dict(value)
        if "question" not in data:
            for alias in ("text", "prompt", "title", "label", "message"):
                if isinstance(data.get(alias), str):
                    data["question"] = data.pop(alias)
                    break
        options = data.get("options")
        if isinstance(options, str):
            # A single string where a list belongs. Newlines first: an option
            # may legitimately contain a comma, a newline never does.
            parts = options.split("\n") if "\n" in options else options.split(",")
            data["options"] = [part.strip() for part in parts if part.strip()]
        elif isinstance(options, (tuple, set)):
            data["options"] = [str(option) for option in options]
        return data

    question: str = Field(
        description="The question text shown to the user (one or more sentences).",
    )
    options: list[str] | None = Field(
        default=None,
        description=(
            "Optional list of suggested answers. The desktop UI renders one "
            "button per option; the user can also type a free-form response."
        ),
    )
    multiple: bool = Field(
        default=False,
        description=(
            "Set to true when the user may select more than one value from "
            "`options`. The desktop UI keeps the question open until the user "
            "submits all selected values."
        ),
    )
    recommended: str | None = Field(
        default=None,
        description=(
            "If you have a clear preference, set this to the exact string of "
            "your recommended option from `options`. The desktop UI tags that "
            "option with a '(Recommended)' badge so the user can accept your "
            "suggestion in one click. Leave None when no option is clearly "
            "better than the others."
        ),
    )
