"""Access release configuration generated into packaged runtime wheels."""

from __future__ import annotations

try:
    from local_runtime import _embedded_release as _generated_release
except ImportError:
    # Editable/source installs do not generate release configuration or a
    # packaged variant. They retain explicit development/test overrides.
    EMBEDDED_RELEASE_CONFIG: dict[str, str] = {}
    EMBEDDED_VARIANT: dict[str, str] = {}
else:
    EMBEDDED_RELEASE_CONFIG = getattr(_generated_release, "EMBEDDED_RELEASE_CONFIG", {})
    EMBEDDED_VARIANT = getattr(_generated_release, "EMBEDDED_VARIANT", {})


def embedded_release_value(key: str) -> str:
    """Return a normalized packaged release value without exposing it in logs."""

    value = EMBEDDED_RELEASE_CONFIG.get(key, "")
    return value.strip() if isinstance(value, str) else ""


def embedded_runtime_variant() -> dict[str, str]:
    """Return the normalized variant packaged into the runtime wheel."""

    return {
        key: value.strip()
        for key, value in EMBEDDED_VARIANT.items()
        if isinstance(key, str) and isinstance(value, str) and value.strip()
    }
