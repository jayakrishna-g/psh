"""Health and readiness routes.

Two distinct endpoints with different semantics:

- ``/health`` is a process-level liveness probe. Returns 200 unconditionally
  while the FastAPI app is serving. Used by bootstrap to wait for the daemon
  to bind, and by background monitors to detect a crashed process. Cheap and
  always-on. Includes the latest observed and debounced connectivity facts so
  desktop clients do not duplicate hosted-service probes.

- ``/ready`` is a service-level readiness probe. Returns 200 only when all
  startup-side resources are wired up: ``ChatManager`` constructed, DB
  connection open, settings loaded. Used by bootstrap to wait for the daemon
  to be *usable* (not just listening). Returns 503 with the same error
  envelope shape as the rest of the API while still warming up.
"""

from __future__ import annotations

import os
import time
from typing import TYPE_CHECKING, Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

if TYPE_CHECKING:
    import uvicorn
from local_runtime.deps import SessionManagerDep, SessionManagerOptionalDep
from local_runtime.gateway.health import (
    connectivity_status,
    gateway_reachable,
    refresh_gateway_health,
)
from local_runtime.settings import VARIANT
from local_runtime.version import RUNTIME_API_VERSION, get_runtime_version

router = APIRouter(tags=["health"])
activity_router = APIRouter(prefix="/api/runtime", tags=["runtime"])

_start_time = time.time()

_uvicorn_server: uvicorn.Server | None = None


def set_uvicorn_server(server: uvicorn.Server) -> None:
    """Register the running uvicorn Server so the shutdown route can stop it.

    Called once from ``cli.serve()`` just before ``server.run()``. Lets
    ``/api/runtime/shutdown`` request a graceful in-band stop (flip
    ``should_exit``) instead of sending a process signal — identical behavior
    on POSIX and Windows.
    """
    global _uvicorn_server
    _uvicorn_server = server


def _reported_gateway_reachability(request: Request) -> bool | None:
    effective = connectivity_status().effective.gateway_reachable
    if effective is not None:
        return effective
    raw_reachable = gateway_reachable()
    if raw_reachable is None:
        return None
    network_probe = getattr(request.app.state, "network_probe", None)
    if network_probe is None:
        return raw_reachable
    return network_probe.gateway_reachable


@router.get("/health", operation_id="health_check")
async def health(request: Request, manager: SessionManagerOptionalDep) -> dict[str, Any]:
    """Process-level liveness — always 200 while the app is serving."""
    scope_user_id = None
    if manager is not None and manager.settings.scope_user_id is not None:
        scope_user_id = str(manager.settings.scope_user_id)
    return {
        "ok": True,
        "version": get_runtime_version(),
        "variant": VARIANT.get("variant", "prod"),
        "pid": os.getpid(),
        "storage_owner_id": getattr(request.app.state, "storage_owner_id", None),
        "uptime": int(time.time() - _start_time),
        "scope_user_id": scope_user_id,
        "api_version": RUNTIME_API_VERSION,
        "features": {
            "composer_preferences": True,
            "store_proxy": True,
            "streaming_text_delta": True,
            "client_context": True,
            "outer_pydantic_agent": True,
        },
        "gateway_reachable": _reported_gateway_reachability(request),
        "connectivity": connectivity_status().as_dict(),
    }


@activity_router.get("/activity", operation_id="runtime_activity")
async def runtime_activity(manager: SessionManagerDep) -> dict[str, Any]:
    """Authenticated snapshot of user-visible work owned by this runtime."""
    active_turn_count = manager.active_turn_count()
    background_task_count = manager.running_background_task_count()
    running_chats, waiting_for_input_chats = await manager.activity_chat_items()
    return {
        "active": (
            active_turn_count > 0
            or background_task_count > 0
            or bool(waiting_for_input_chats)
        ),
        "turns": active_turn_count,
        "background_tasks": background_task_count,
        "waiting_for_input": len(waiting_for_input_chats),
        "running_chats": running_chats,
        "waiting_for_input_chats": waiting_for_input_chats,
    }


@router.post("/health/recheck", operation_id="gateway_health_recheck")
async def recheck_gateway_health(request: Request) -> dict[str, Any]:
    """Force an immediate hosted-connectivity probe for user-initiated retry."""
    raw_reachable = await refresh_gateway_health(include_diagnostics=True)
    reachable = _reported_gateway_reachability(request)
    return {
        "gateway_reachable": raw_reachable if reachable is None else reachable,
        "connectivity": connectivity_status().as_dict(),
    }


@router.get("/ready", operation_id="ready_check")
async def ready(request: Request, manager: SessionManagerOptionalDep) -> Any:
    """Service-level readiness — 200 only when ChatManager is wired up."""
    startup_error = getattr(request.app.state, "startup_error", None)
    if startup_error is not None:
        request_id = getattr(request.state, "request_id", "")
        body = {
            **startup_error,
            "request_id": request_id,
        }
        return JSONResponse(status_code=503, content=body)
    if manager is None:
        request_id = getattr(request.state, "request_id", "")
        body = {
            "code": "not_ready",
            "message": "Runtime is still initializing",
            "request_id": request_id,
            "details": {"reason": "session_manager_not_constructed"},
        }
        return JSONResponse(status_code=503, content=body)

    return {
        "ready": True,
        "version": get_runtime_version(),
        "variant": VARIANT.get("variant", "prod"),
        "pid": os.getpid(),
        "storage_owner_id": getattr(request.app.state, "storage_owner_id", None),
        "uptime": int(time.time() - _start_time),
    }


@router.post("/api/runtime/shutdown", operation_id="shutdown_runtime", tags=["runtime"])
async def shutdown_runtime() -> dict[str, bool]:
    # Graceful, signal-free, cross-platform: flip uvicorn's should_exit so the
    # serve loop unwinds and the ASGI lifespan shutdown runs. No-op if no server
    # was registered (e.g. the route mounted in isolation under test).
    if _uvicorn_server is not None:
        _uvicorn_server.should_exit = True
    return {"ok": True}
