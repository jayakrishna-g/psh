"""The Runtime's LLM registry; its parts live in the ``registry_*`` modules."""

from __future__ import annotations

from .registry_base import (
    DEFAULT_CONTEXT_WINDOW,
    GENERIC_REASONING_LEVELS,
    SYSTEM_PROVIDER_IDS,
    CAIRNLY_GATEWAY_PROVIDER_ID,
    LlmRegistryError,
)
from .registry_catalog import (
    GATEWAY_MODEL_CACHE_TTL_SECONDS,
    INCOGNITO_MODEL_CACHE_TTL_SECONDS,
    MARKETPLACE_ERROR_CACHE_TTL_SECONDS,
    MARKETPLACE_INCOGNITO_MODELS_PATH,
    MARKETPLACE_LITELLM_PRICES_PATH,
    MARKETPLACE_PROVIDER_PRESETS_PATH,
    MODEL_CATALOG_ERROR_RETRY_SECONDS,
    PRICING_CACHE_TTL_SECONDS,
    PROVIDER_PRESET_CACHE_TTL_SECONDS,
    LlmRegistryCatalog,
)
from .registry_models import LlmRegistryModels
from .registry_providers import LlmRegistryProviders


class LlmRegistry(LlmRegistryProviders, LlmRegistryModels, LlmRegistryCatalog):
    """Runtime-owned registry for system and user-configured LLMs.

    Each base class owns one part of it (see ``registry_base.py``).
    """


__all__ = [
    "LlmRegistry",
    "CAIRNLY_GATEWAY_PROVIDER_ID",
    "SYSTEM_PROVIDER_IDS",
    "DEFAULT_CONTEXT_WINDOW",
    "GENERIC_REASONING_LEVELS",
    "MARKETPLACE_PROVIDER_PRESETS_PATH",
    "MARKETPLACE_LITELLM_PRICES_PATH",
    "MARKETPLACE_INCOGNITO_MODELS_PATH",
    "PROVIDER_PRESET_CACHE_TTL_SECONDS",
    "INCOGNITO_MODEL_CACHE_TTL_SECONDS",
    "PRICING_CACHE_TTL_SECONDS",
    "GATEWAY_MODEL_CACHE_TTL_SECONDS",
    "MARKETPLACE_ERROR_CACHE_TTL_SECONDS",
    "MODEL_CATALOG_ERROR_RETRY_SECONDS",
    "LlmRegistryError",
]
