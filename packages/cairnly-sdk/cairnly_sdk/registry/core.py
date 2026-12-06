"""Low-level HTTP client for registry discovery/status APIs."""

from __future__ import annotations

from ._http import HttpSessionMixin
from .downdetector import DowndetectorOps


class RegistryHTTPClient(HttpSessionMixin, DowndetectorOps):
    """Async HTTP client covering registry-owned endpoints."""
