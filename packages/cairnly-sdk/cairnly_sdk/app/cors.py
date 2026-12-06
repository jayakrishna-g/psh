"""CORS configuration for ``CairnlyService``.

A single source for the permissive CORS defaults that every Cairnly service was
duplicating before this lived in the SDK.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware


@dataclass(slots=True)
class CORSConfig:
    allow_origins: list[str] = field(default_factory=lambda: ["*"])
    allow_credentials: bool = False
    allow_methods: list[str] = field(default_factory=lambda: ["*"])
    allow_headers: list[str] = field(default_factory=lambda: ["*"])
    expose_headers: list[str] = field(default_factory=list)
    max_age: int = 600

    def __post_init__(self) -> None:
        if self.allow_credentials and "*" in self.allow_origins:
            raise ValueError(
                "CORS allow_credentials=True requires explicit allow_origins; "
                "browsers reject Access-Control-Allow-Origin='*' with credentials.",
            )

    @classmethod
    def permissive(cls) -> CORSConfig:
        return cls()


def install_cors(app: FastAPI, config: CORSConfig) -> None:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=config.allow_origins,
        allow_credentials=config.allow_credentials,
        allow_methods=config.allow_methods,
        allow_headers=config.allow_headers,
        expose_headers=config.expose_headers,
        max_age=config.max_age,
    )
