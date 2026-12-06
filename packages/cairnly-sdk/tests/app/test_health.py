"""Readiness probes feed `/ready`."""

from __future__ import annotations

from fastapi.testclient import TestClient

from cairnly_sdk.app import CairnlyService


def test_ready_with_passing_probes() -> None:
    app = CairnlyService(title="HealthA")

    @app.readiness_probe
    async def db_alive() -> bool:
        return True

    @app.readiness_probe
    async def cache_alive() -> dict[str, bool]:
        return {"ok": True}

    client = TestClient(app)
    r = client.get("/ready")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"
    assert body["checks"]["db_alive"] is True
    assert body["checks"]["cache_alive"] == {"ok": True}


def test_ready_with_failing_probe_returns_503() -> None:
    app = CairnlyService(title="HealthB")

    @app.readiness_probe
    async def db_alive() -> bool:
        return False

    client = TestClient(app)
    r = client.get("/ready")
    assert r.status_code == 503
    assert r.json()["status"] == "unavailable"


def test_ready_with_probe_exception_returns_503() -> None:
    app = CairnlyService(title="HealthC")

    @app.readiness_probe
    async def boom() -> bool:
        raise RuntimeError("kaboom")

    client = TestClient(app)
    r = client.get("/ready")
    assert r.status_code == 503
    body = r.json()
    assert body["checks"]["boom"]["ok"] is False
    assert "kaboom" in body["checks"]["boom"]["error"]


def test_ready_with_sync_probe() -> None:
    app = CairnlyService(title="HealthD")

    @app.readiness_probe
    def sync_check() -> bool:
        return True

    client = TestClient(app)
    r = client.get("/ready")
    assert r.status_code == 200
    assert r.json()["checks"]["sync_check"] is True


def test_add_readiness_probe_method_form() -> None:
    app = CairnlyService(title="HealthE")

    async def probe() -> bool:
        return True

    app.add_readiness_probe(probe)
    client = TestClient(app)
    r = client.get("/ready")
    assert r.status_code == 200
