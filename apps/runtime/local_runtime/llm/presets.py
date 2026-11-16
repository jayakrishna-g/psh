from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

from .schemas import ProviderKind, ProviderPreset, ProviderPresetCatalog

_PRESETS_PATH = Path(__file__).with_name("provider_presets.json")


def validate_provider_preset_catalog_payload(payload: dict) -> ProviderPresetCatalog:
    return ProviderPresetCatalog.model_validate(payload)


@lru_cache(maxsize=1)
def provider_preset_catalog() -> ProviderPresetCatalog:
    return ProviderPresetCatalog.model_validate_json(_PRESETS_PATH.read_text(encoding="utf-8"))


@lru_cache(maxsize=1)
def provider_presets_by_kind() -> dict[str, ProviderPreset]:
    catalog = provider_preset_catalog()
    return {preset.kind: preset for preset in catalog.providers}


def provider_preset(kind: ProviderKind) -> ProviderPreset:
    return provider_presets_by_kind()[kind]


def generic_provider_preset(kind: ProviderKind) -> ProviderPreset:
    return ProviderPreset.model_validate(
        {
            "kind": kind,
            "display_name": kind.replace("_", " ").replace("-", " ").title(),
            "description": "OpenAI-compatible provider preset.",
            "icon_key": "openai_compatible",
            "brand_color": "#64748B",
            "base_url": None,
            "base_url_editable": True,
            "system_managed": False,
            "readonly": False,
            "auth": {
                "type": "optional_api_key",
                "field_label": "API key",
                "placeholder": "Optional",
                "help": "Use the API key required by your compatible provider, if any.",
                "api_key_url": None,
            },
            "docs_url": None,
            "model_discovery": {
                "strategy": "openai_models",
                "path": "/models",
                "requires_api_key": False,
            },
        }
    )


def provider_preset_catalog_json() -> dict:
    # Return the exact JSON shape after validation so UI metadata remains stable.
    provider_preset_catalog()
    return json.loads(_PRESETS_PATH.read_text(encoding="utf-8"))
