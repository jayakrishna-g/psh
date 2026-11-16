"""Unit tests for runtime display-only model pricing resolution."""

from __future__ import annotations

from local_runtime.llm.pricing import resolve_context_length, resolve_pricing


def test_inline_openrouter_pricing_is_converted_to_per_mtok() -> None:
    pricing = resolve_pricing(
        "openrouter",
        "openai/gpt-4o",
        inline={"prompt": "0.00001", "completion": "0.00005"},
    )

    assert pricing is not None
    assert pricing.source == "openrouter"
    assert pricing.input_per_mtok == 10.0
    assert pricing.output_per_mtok == 50.0


def test_inline_pricing_takes_priority_over_marketplace_map() -> None:
    pricing = resolve_pricing(
        "openrouter",
        "openai/gpt-4o",
        inline={"prompt": "0.000002"},
        price_map={"openai/gpt-4o": {"in": 0.0001, "out": 0.0002}},
    )

    assert pricing is not None
    assert pricing.source == "openrouter"
    assert pricing.input_per_mtok == 2.0


def test_marketplace_price_map_fallback_by_provider_prefix() -> None:
    pricing = resolve_pricing(
        "openai",
        "gpt-4o",
        price_map={"openai/gpt-4o": {"in": 0.0000025, "out": 0.00001}},
    )

    assert pricing is not None
    assert pricing.source == "litellm"
    assert pricing.input_per_mtok == 2.5
    assert pricing.output_per_mtok == 10.0


def test_unknown_model_has_no_pricing() -> None:
    assert resolve_pricing("openai", "not-real", price_map={}) is None
    assert resolve_pricing("openai", None, price_map={}) is None


def test_context_length_falls_back_to_marketplace_metadata_by_provider_prefix() -> None:
    metadata = {
        "openai/gpt-test": {
            "in": 0.0000025,
            "context_length": 400_000,
        }
    }

    assert resolve_context_length("openai", "gpt-test", metadata_map=metadata) == 400_000
    assert resolve_context_length("openai", "unknown", metadata_map=metadata) is None


def test_context_length_matches_benchlm_slug_punctuation() -> None:
    metadata = {
        "openai/gpt-5-4": {"context_length": 1_050_000},
        "gemini/gemini-2-5-flash": {"context_length": 1_000_000},
        "gpt-5-4": {"context_length": 1_050_000},
        "deepseek-v4-flash": {"context_length": 1_000_000},
    }

    assert resolve_context_length("openai", "gpt-5.4", metadata_map=metadata) == 1_050_000
    assert (
        resolve_context_length(
            "google_gla",
            "gemini-2.5-flash",
            metadata_map=metadata,
        )
        == 1_000_000
    )
    assert (
        resolve_context_length(
            "openai_compatible",
            "gpt-5.4",
            metadata_map=metadata,
        )
        == 1_050_000
    )
    assert (
        resolve_context_length(
            "openai_compatible",
            "deepseek-v4-flash-0731",
            metadata_map=metadata,
        )
        == 1_000_000
    )


def test_context_length_does_not_guess_when_canonical_matches_disagree() -> None:
    metadata = {
        "gpt-5-4": {"context_length": 400_000},
        "gpt5.4": {"context_length": 1_000_000},
    }

    assert (
        resolve_context_length(
            "openai_compatible",
            "GPT 5 4",
            metadata_map=metadata,
        )
        is None
    )
