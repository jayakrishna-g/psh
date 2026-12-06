from __future__ import annotations

from cairnly_sdk.core.composer import (
    ComposerPreferences,
    normalize_composer_preferences,
    normalize_identifier_list,
    normalize_optional_identifier,
)


def test_normalize_optional_identifier_trims_blank_strings() -> None:
    assert normalize_optional_identifier("  demo  ") == "demo"
    assert normalize_optional_identifier("   ") is None
    assert normalize_optional_identifier(None) is None


def test_normalize_identifier_list_dedupes_and_trims() -> None:
    assert normalize_identifier_list([" tool-a ", "tool-b", "tool-a", "", "tool-b"]) == [
        "tool-a",
        "tool-b",
    ]


def test_normalize_composer_preferences_trims_the_model_and_tools() -> None:
    prefs = normalize_composer_preferences(
        {
            "llm_id": " override-llm ",
            "extra_tool_server_ids": [" tool-a ", "tool-a", "tool-b"],
        }
    )

    assert prefs == ComposerPreferences(
        llm_id="override-llm",
        extra_tool_server_ids=["tool-a", "tool-b"],
    )


def test_normalize_composer_preferences_ignores_the_retired_service_field() -> None:
    # Old chats stored `selected_service`; it no longer gates the model choice.
    prefs = normalize_composer_preferences({"selected_service": "auto", "llm_id": "glm-5"})

    assert prefs == ComposerPreferences(llm_id="glm-5")
