"""Gateway response fakes shared by runtime API tests."""

from __future__ import annotations

from local_runtime.composer import normalize_composer_preferences
from local_runtime.schemas.common import ComposerPreferences


def _normalized_payload(
    preferences: ComposerPreferences | dict[str, object] | None,
) -> dict[str, object]:
    """Shape returned by the gateway's legacy composer resolver."""
    normalized = normalize_composer_preferences(preferences)
    return {
        "composer_preferences": {
            "selected_service": None,
            "llm_id": normalized.llm_id,
            "extra_tool_server_ids": list(normalized.extra_tool_server_ids),
            "disabled_mcp_server_ids": list(normalized.disabled_mcp_server_ids),
        },
        "selected_service": "auto",
        "overrides_enabled": False,
        "selected_agent": None,
        "default_llm_id": None,
        "default_llm": None,
        "selected_llm_id": normalized.llm_id,
        "selected_llm": None,
        "bound_mcp_servers": [],
        "extra_tool_servers": [],
        "effective_model_name": normalized.llm_id,
        "request_params": {
            **({"llm_id": normalized.llm_id} if normalized.llm_id else {}),
            **(
                {"extra_tool_server_ids": normalized.extra_tool_server_ids}
                if normalized.extra_tool_server_ids
                else {}
            ),
        },
    }



async def _gateway_offline(self, *, method, path, gateway_url=None, json_body=None):
    raise RuntimeError("gateway offline")
