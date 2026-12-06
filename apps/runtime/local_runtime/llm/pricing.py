"""Approximate model pricing resolution.

Runtime pricing is display-only metadata. The runtime never bundles a LiteLLM
price snapshot; it consumes the Marketplace-served map when available and also
understands provider-inline pricing such as OpenRouter's per-model payload.
"""

from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Any

from .schemas import ModelPricing, ProviderKind, normalize_non_empty

ModelMetadataMap = dict[str, dict[str, float | int]]

_PROVIDER_KEY_PREFIXES: dict[str, tuple[str, ...]] = {
    "anthropic": ("anthropic/",),
    "google_gla": ("gemini/", "google/"),
    "groq": ("groq/",),
    "openai": ("openai/",),
    "openrouter": (),
    "cairnly_gateway": (),
    "openai_compatible": (),
    "deepseek": ("deepseek/",),
    "moonshot": ("moonshot/", "moonshotai/"),
    "dashscope": ("dashscope/", "qwen/", "alibaba/"),
    "zhipu": ("zhipu/", "zai/", "zai-org/"),
    "siliconflow": ("siliconflow/",),
    "ollama": ("ollama/",),
    "litellm": (),
}

_DATED_MODEL_SUFFIX = re.compile(
    r"(?:[-_.](?:19|20)\d{2}[-_.]\d{1,2}[-_.]\d{1,2}|[-_.]\d{8}|[-_.]\d{4})$"
)


def _candidate_keys(kind: ProviderKind, model_name: str) -> Iterable[str]:
    yield model_name
    lower = model_name.lower()
    if lower != model_name:
        yield lower
    for prefix in _PROVIDER_KEY_PREFIXES.get(kind, ()):
        if not lower.startswith(prefix):
            yield f"{prefix}{model_name}"
            if lower != model_name:
                yield f"{prefix}{lower}"


def _context_candidate_keys(kind: ProviderKind, model_name: str) -> Iterable[str]:
    yield from _candidate_keys(kind, model_name)
    base_name = _DATED_MODEL_SUFFIX.sub("", model_name)
    if base_name != model_name:
        yield from _candidate_keys(kind, base_name)


def _canonical_metadata_key(value: str) -> str:
    return "".join(character for character in value.casefold() if character.isalnum())


def _number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int | float):
        return float(value)
    if isinstance(value, str):
        try:
            return float(value)
        except ValueError:
            return None
    return None


def _per_mtok(value: float | None) -> float | None:
    if value is None:
        return None
    return value * 1_000_000


def _from_openrouter_inline(inline: dict[str, Any] | None) -> ModelPricing | None:
    if not inline:
        return None
    prompt = _number(inline.get("prompt"))
    completion = _number(inline.get("completion"))
    if prompt is None and completion is None:
        return None
    return ModelPricing(
        input_per_mtok=_per_mtok(prompt),
        output_per_mtok=_per_mtok(completion),
        source="openrouter",
    )


def _from_price_map(
    kind: ProviderKind,
    model_name: str,
    prices: ModelMetadataMap,
) -> ModelPricing | None:
    for key in _candidate_keys(kind, model_name):
        entry = prices.get(key)
        if not entry:
            continue
        return ModelPricing(
            input_per_mtok=_per_mtok(_number(entry.get("in"))),
            output_per_mtok=_per_mtok(_number(entry.get("out"))),
            source="litellm",
        )
    return None


def resolve_context_length(
    kind: ProviderKind,
    model_name: str | None,
    *,
    metadata_map: ModelMetadataMap | None = None,
) -> int | None:
    """Return best-effort context metadata for a provider model.

    The Marketplace map combines pricing metadata with BenchLM context-window
    metadata and is only a fallback. Provider-reported metadata and persisted
    user overrides are applied by callers before consulting this map.
    """

    normalized = normalize_non_empty(model_name)
    if normalized is None or metadata_map is None:
        return None
    candidates = tuple(dict.fromkeys(_context_candidate_keys(kind, normalized)))
    for key in candidates:
        entry = metadata_map.get(key)
        if not entry:
            continue
        raw = entry.get("context_length")
        if isinstance(raw, bool) or not isinstance(raw, int | float | str):
            continue
        try:
            value = int(raw)
        except (TypeError, ValueError):
            continue
        if value > 0:
            return value
    canonical_candidates = {_canonical_metadata_key(key) for key in candidates}
    inferred: set[int] = set()
    for key, entry in metadata_map.items():
        if _canonical_metadata_key(key) not in canonical_candidates:
            continue
        raw = entry.get("context_length")
        if isinstance(raw, bool) or not isinstance(raw, int | float | str):
            continue
        try:
            value = int(raw)
        except (TypeError, ValueError):
            continue
        if value > 0:
            inferred.add(value)
    if len(inferred) == 1:
        return inferred.pop()
    return None


def resolve_pricing(
    kind: ProviderKind,
    model_name: str | None,
    *,
    inline: dict[str, Any] | None = None,
    price_map: ModelMetadataMap | None = None,
) -> ModelPricing | None:
    """Best-effort approximate pricing for a model.

    OpenRouter inline pricing wins because it comes directly from the provider.
    The Marketplace LiteLLM map is the fallback for providers that do not return
    price metadata in their model-list APIs.
    """
    normalized = normalize_non_empty(model_name)
    if normalized is None:
        return None
    inline_pricing = _from_openrouter_inline(inline)
    if inline_pricing is not None:
        return inline_pricing
    if price_map is not None:
        return _from_price_map(kind, normalized, price_map)
    return None
