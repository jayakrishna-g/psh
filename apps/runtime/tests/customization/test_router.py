"""Tests for the user-level customization API."""

from __future__ import annotations

import json
from typing import Any

from fastapi.testclient import TestClient
from local_runtime.customization import CUSTOMIZATION_FILE_NAME
from local_runtime.main import create_runtime_app
from local_runtime.schemas.customization import MAX_CUSTOM_INSTRUCTIONS_CHARS


def test_customization_route_returns_defaults_without_creating_a_file(
    runtime_settings: Any,
) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        response = client.get("/api/customization")

    assert response.status_code == 200
    assert response.json() == {
        "tone": "default",
        "custom_instructions": "",
    }
    assert not (runtime_settings.resolved_data_dir / CUSTOMIZATION_FILE_NAME).exists()


def test_customization_route_persists_complete_settings(
    runtime_settings: Any,
) -> None:
    app = create_runtime_app(runtime_settings)
    payload = {
        "tone": "professional",
        "custom_instructions": "Use short headings and explain acronyms.",
    }

    with TestClient(app) as client:
        update_response = client.put("/api/customization", json=payload)
        read_response = client.get("/api/customization")

    assert update_response.status_code == 200
    assert update_response.json() == payload
    assert read_response.status_code == 200
    assert read_response.json() == payload
    stored = json.loads(
        (runtime_settings.resolved_data_dir / CUSTOMIZATION_FILE_NAME).read_text(encoding="utf-8")
    )
    assert stored == payload


def test_customization_route_validates_tone_and_instruction_length(
    runtime_settings: Any,
) -> None:
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        invalid_tone = client.put(
            "/api/customization",
            json={"tone": "sarcastic", "custom_instructions": ""},
        )
        oversized_instructions = client.put(
            "/api/customization",
            json={
                "tone": "default",
                "custom_instructions": "x" * (MAX_CUSTOM_INSTRUCTIONS_CHARS + 1),
            },
        )

    assert invalid_tone.status_code == 422
    assert oversized_instructions.status_code == 422


def test_customization_route_refuses_non_file_storage(
    runtime_settings: Any,
) -> None:
    customization_path = runtime_settings.resolved_data_dir / CUSTOMIZATION_FILE_NAME
    customization_path.mkdir(parents=True)
    app = create_runtime_app(runtime_settings)

    with TestClient(app) as client:
        read_response = client.get("/api/customization")
        write_response = client.put(
            "/api/customization",
            json={"tone": "friendly", "custom_instructions": ""},
        )

    assert read_response.status_code == 409
    assert write_response.status_code == 409
    assert customization_path.is_dir()
