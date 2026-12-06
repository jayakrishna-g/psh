"""Shared Pydantic models for MCP elicitation across all outer agents.

Elicitation allows MCP servers to request user input (form data or URL navigation)
during tool execution. These models define the wire format used in WebSocket messages
between outer agents (local runtime / BFF) and clients (CLI / VSCode / web).

The consolidated worker does NOT support elicitation — its MCP servers must only
provide tools. See the inner/outer agent boundary documentation for details.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field


class ElicitationRequest(BaseModel):
    """Emitted in the stream when an MCP server requests user input.

    Sent as a ``ServerMessage`` over WebSocket to the client.
    The client should render a form (form mode) or open a URL (url mode)
    and send back an ``ElicitationResponse``.
    """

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
    """Client sends this back to resolve a pending elicitation.

    Sent as a ``ClientMessage`` over WebSocket from the client.
    """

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
