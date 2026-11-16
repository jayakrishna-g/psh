"""Helpers for normalizing gateway LLM model catalog payloads."""

from __future__ import annotations

from typing import Any


def _model_entries(payload: Any) -> list[dict[str, Any]]:
    models = payload.get("data", []) if isinstance(payload, dict) else []
    return [model for model in models if isinstance(model, dict)]


def context_windows_from_models_payload(payload: Any) -> dict[str, int]:
    """Return ``{llm_id: context_length}`` for valid model catalog entries."""
    context_windows: dict[str, int] = {}
    for model in _model_entries(payload):
        model_id = model.get("id")
        if not isinstance(model_id, str) or not model_id:
            continue
        for key in ("context_length", "max_input_tokens", "max_tokens", "context_window"):
            value = model.get(key)
            if not isinstance(value, int | float | str):
                continue
            try:
                context_window = int(value)
            except ValueError:
                continue
            if context_window > 0:
                context_windows[model_id] = context_window
                break
    return context_windows


def store_llms_from_models_payload(payload: Any) -> list[dict[str, Any]]:
    """Map OpenAI-compatible model entries to renderer ``StoreLlm`` shape."""
    llms: list[dict[str, Any]] = []
    context_windows = context_windows_from_models_payload(payload)
    for model in _model_entries(payload):
        model_id = model.get("id")
        if not isinstance(model_id, str) or not model_id:
            continue
        entry: dict[str, Any] = {
            "llm_id": model_id,
            "display_name": model.get("display_name") or model_id,
        }
        model_name = model.get("model_name")
        if isinstance(model_name, str) and model_name:
            entry["model_name"] = model_name
        context_window = context_windows.get(model_id)
        if context_window is not None:
            entry["context_length"] = context_window
        llms.append(entry)
    return llms
