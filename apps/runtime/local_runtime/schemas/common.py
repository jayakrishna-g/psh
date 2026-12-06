"""Shared API schema fragments."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, StrictBool, StrictStr, model_validator

HostClient = Literal["cli", "vscode", "web", "desktop", "other"]

class ComposerPreferences(BaseModel):
    harness_id: str = Field(default="cairnly", pattern=r"^[a-z][a-z0-9_-]{0,63}$")
    mode: str | None = None
    llm_id: str | None = None
    incognito: bool = False
    # Auto mode: a review model answers the approval prompts it judges routine
    # so the run does not stop for them. Off by default and per-chat — never a
    # workspace setting, because it is the user delegating their own approval.
    #
    # StrictBool, unlike every other flag here: pydantic's lax mode coerces
    # "true", "yes" and 1 to True, so a plain `bool` would let a malformed
    # request switch off the approval prompts and report success. Anything but
    # a real boolean is a 422 rather than a silent yes.
    auto_mode: StrictBool = False
    # Per-chat thinking/reasoning effort: ``low`` | ``high`` | ``max``;
    # ``None`` means thinking is off / provider default.
    thinking_level: str | None = None
    extra_tool_server_ids: list[str] = Field(default_factory=list)
    # Per-chat "off" switches. Carries a mix of two namespaces, each consumed
    # by its own path with no collision: runtime-default server_ids (e.g.
    # "mr_hub", filtered in the defaults acquisition) AND config-pool
    # aliases from .cairnly/mcp.json / global mcp.json (filtered in
    # Workspace.mcp_toolsets/get_tools/tool_count). Disabling here hides the
    # server from THIS chat only; the shared pool connection stays up.
    disabled_mcp_server_ids: list[str] = Field(default_factory=list)
    enabled_runtime_default_mcp_server_ids: list[str] = Field(default_factory=list)
    # An external harness's own settings (model, mode, effort), by the option
    # id its agent advertises; applied to its session before each turn. Left
    # out when empty, so a native chat's preferences read as they always did.
    harness_options: dict[str, StrictStr | StrictBool] = Field(
        default_factory=dict, exclude_if=lambda value: not value
    )


    @model_validator(mode="after")
    def _auto_mode_needs_a_mode_that_asks(self) -> ComposerPreferences:
        """Auto mode is meaningless in ``dangerous-edit`` — clear it there.

        That mode loads no permission evaluator and asks for nothing, so there
        is no approval for the reviewer to stand in for; the builder already
        declines to construct one. Without this, the *stored* preference
        survived a trip through ``dangerous-edit`` and silently re-armed on the
        way back. The picker clears it in the UI; doing it here makes "never
        offered in dangerous-edit" true of the data as well, for any client.
        """

        if self.auto_mode and self.mode == "dangerous-edit":
            object.__setattr__(self, "auto_mode", False)
        return self


class ClientContext(BaseModel):
    """Host/client metadata surfaced to the local-runtime agent."""

    host_client: HostClient = "other"
    client_name: str | None = None
    platform: str | None = None
    shell: str | None = None


class LocalToolSummary(BaseModel):
    alias: str
    name: str
    description: str | None = None
