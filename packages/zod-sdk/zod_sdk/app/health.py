"""Default ``/health`` (liveness) and ``/ready`` (readiness) endpoints.

Liveness must never query downstreams -- it answers "is this process running?"
Readiness probes a service-supplied list of async checks and returns 503 when
any one fails.
"""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import Awaitable, Callable
from typing import Any, Union

from fastapi import APIRouter, Response, status

ProbeResult = Union[bool, dict[str, Any]]  # noqa: UP007
ReadinessProbe = Callable[[], ProbeResult | Awaitable[ProbeResult]]


def make_health_router(
    *,
    probes: list[ReadinessProbe] | None = None,
    health_path: str = "/health",
    ready_path: str = "/ready",
) -> APIRouter:
    router = APIRouter()
    probes = probes if probes is not None else []

    @router.get(health_path)
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @router.get(ready_path)
    async def ready(response: Response) -> dict[str, Any]:
        if not probes:
            return {"status": "ok", "checks": {}}
        results = await _run_probes(probes)
        ok = all(_is_ok(r) for r in results.values())
        if not ok:
            response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
        return {"status": "ok" if ok else "unavailable", "checks": results}

    return router


async def _run_probes(probes: list[ReadinessProbe]) -> dict[str, ProbeResult]:
    names = [getattr(p, "__name__", f"probe_{idx}") for idx, p in enumerate(probes)]
    coros = [_invoke(p) for p in probes]
    raw = await asyncio.gather(*coros, return_exceptions=True)
    out: dict[str, ProbeResult] = {}
    for name, result in zip(names, raw):  # noqa: B905
        if isinstance(result, BaseException):
            out[name] = {"ok": False, "error": str(result)}
        else:
            out[name] = result
    return out


async def _invoke(probe: ReadinessProbe) -> ProbeResult:
    value = probe()
    if inspect.isawaitable(value):
        return await value  # type: ignore[no-any-return]
    return value  # type: ignore[return-value]


def _is_ok(result: ProbeResult) -> bool:
    if isinstance(result, bool):
        return result
    if isinstance(result, dict):
        ok = result.get("ok")
        if isinstance(ok, bool):
            return ok
        return True
    return False


__all__ = ["ReadinessProbe", "make_health_router"]
