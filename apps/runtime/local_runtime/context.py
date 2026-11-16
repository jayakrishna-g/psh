"""Client metadata surfaced to the agent.

`ClientContext` carries only host-side metadata (where the request came from
and what shell/platform the user is on). The workspace path comes from the
workspace row keyed by `workspace_id`, never from this struct.
"""

from __future__ import annotations

from local_runtime.schemas.common import ClientContext


def normalize_client_context(
    raw: ClientContext | dict[str, object] | None,
    *,
    default_host_client: str = "other",
) -> ClientContext:
    """Normalize incoming client context, defaulting host_client when absent."""
    if isinstance(raw, ClientContext):
        return raw
    if raw is None:
        return ClientContext.model_validate({"host_client": default_host_client})
    return ClientContext.model_validate({"host_client": default_host_client, **raw})
