"""Unit tests for the local-runtime composer preferences."""

from __future__ import annotations

from local_runtime.composer import normalize_composer_preferences
from local_runtime.schemas.common import ComposerPreferences


def test_preserves_llm_id_when_mode_is_blank() -> None:
    """The previous SDK normalizer cleared llm_id when selected_service was
    blank — that's exactly the bug we're fixing."""
    result = normalize_composer_preferences({"mode": None, "llm_id": "claude-opus-4-7"})
    assert result.mode is None
    assert result.llm_id == "claude-opus-4-7"


def test_mode_and_llm_id_are_independent() -> None:
    result = normalize_composer_preferences(
        {"mode": "plan", "llm_id": "claude-opus-4-7"}
    )
    assert result.mode == "plan"
    assert result.llm_id == "claude-opus-4-7"


def test_extra_tool_server_ids_are_deduped() -> None:
    result = normalize_composer_preferences(
        {"mode": "edit", "llm_id": "x", "extra_tool_server_ids": ["a", "a", "b", " b ", ""]}
    )
    assert result.extra_tool_server_ids == ["a", "b"]


def test_legacy_selected_service_is_ignored_not_raised() -> None:
    """Web-client payloads may still contain `selected_service`. The local
    normalizer silently drops it (Pydantic ignores extra keys by default)."""
    result = normalize_composer_preferences(
        {"selected_service": "auto", "llm_id": "x"}
    )
    assert result.mode is None
    assert result.llm_id == "x"


def test_accepts_pydantic_model_input() -> None:
    prefs = ComposerPreferences(mode="plan", llm_id="x")
    result = normalize_composer_preferences(prefs)
    assert result.mode == "plan"
    assert result.llm_id == "x"


def test_thinking_level_is_normalized_generic() -> None:
    """The normalizer accepts any non-empty string (case-insensitive,
    trimmed). Vocabulary choices are a UI concern, not a protocol constraint."""
    assert normalize_composer_preferences({"thinking_level": "HIGH"}).thinking_level == "high"
    assert normalize_composer_preferences({"thinking_level": "high"}).thinking_level == "high"
    assert normalize_composer_preferences({"thinking_level": "low"}).thinking_level == "low"
    assert normalize_composer_preferences({"thinking_level": "MAX"}).thinking_level == "max"
    assert normalize_composer_preferences({"thinking_level": "max"}).thinking_level == "max"
    assert normalize_composer_preferences({"thinking_level": "medium"}).thinking_level == "medium"
    assert normalize_composer_preferences({"thinking_level": "xhigh"}).thinking_level == "xhigh"
    assert normalize_composer_preferences({"thinking_level": "  Custom  "}).thinking_level == "custom"
    assert normalize_composer_preferences({"thinking_level": ""}).thinking_level is None
    assert normalize_composer_preferences({"thinking_level": "   "}).thinking_level is None
    assert normalize_composer_preferences({"thinking_level": None}).thinking_level is None
    assert normalize_composer_preferences({"thinking_level": 123}).thinking_level is None


def test_thinking_level_round_trips_through_pydantic_model() -> None:
    prefs = ComposerPreferences(mode="plan", llm_id="x", thinking_level="high")
    result = normalize_composer_preferences(prefs)
    assert result.thinking_level == "high"
    assert result.mode == "plan"
    assert result.llm_id == "x"


def test_empty_input_returns_defaults() -> None:
    result = normalize_composer_preferences(None)
    assert result.mode is None
    assert result.llm_id is None
    assert result.thinking_level is None
    assert result.extra_tool_server_ids == []


def test_model_selection_is_kept_verbatim():
    from local_runtime.composer import normalize_composer_preferences
    for model in ('cairnly-coding', 'custom:cairnly-coding', 'my-provider:model'):
        assert normalize_composer_preferences({'llm_id': model}).llm_id == model
        assert normalize_composer_preferences({'llm_id': model, 'incognito': True}).llm_id == model
