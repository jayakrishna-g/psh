"""Shared test fixtures for the runtime package."""

from __future__ import annotations

import os

# aiofile (the auth store's file I/O) defaults to Linux kernel AIO, whose caio
# context reserves 512 of the host's fs.aio-max-nr (65536) per event loop.
# Tests make an event loop per test, and CI runs several suites with xdist
# workers at once, so contexts awaiting cleanup exhaust the limit and every
# later file open fails with EAGAIN ("Resource temporarily unavailable"). The
# thread backend uses no kernel AIO. Set before anything imports caio, which
# picks its backend on import; xdist workers and Runtimes the tests start
# inherit it.
os.environ.setdefault("CAIO_IMPL", "thread")

import atexit  # noqa: E402
import shutil  # noqa: E402
import tempfile  # noqa: E402
from pathlib import Path  # noqa: E402

# Nothing a test does may reach the developer's own home folder: data under
# ~/.psh, the user's permissions.json, skills, managed worktrees, and the
# one-time move of older ~/.cairnly* / ~/.zod* data folders. Importing the
# runtime's settings below already resolves those paths, so the home is
# replaced here, before any import; `_isolated_home` then gives each test its
# own. xdist workers each import this file and get their own folder.
_PSH_ENV = ("PSH_HOME", "PSH_DATA_DIR", "PSH_RUNTIME_HOME")
_GIT_IDENTITY = "[user]\n\tname = Runtime Test\n\temail = runtime-test@example.invalid\n"


def _fake_home(folder: Path) -> Path:
    folder.mkdir(parents=True, exist_ok=True)
    # Repositories that set no identity of their own still need one to commit.
    (folder / ".gitconfig").write_text(_GIT_IDENTITY, encoding="utf-8")
    return folder


_SESSION_HOME = _fake_home(Path(tempfile.mkdtemp(prefix="psh-test-home-")))
atexit.register(shutil.rmtree, _SESSION_HOME, ignore_errors=True)
os.environ["HOME"] = os.environ["USERPROFILE"] = str(_SESSION_HOME)
for _name in _PSH_ENV:
    os.environ.pop(_name, None)

import aiosqlite  # noqa: E402
import pytest  # noqa: E402
from local_runtime.persistence.sql.engine import init_db, open_db  # noqa: E402
from local_runtime.settings import RuntimeSettings  # noqa: E402

from tests.supabase_fake import SUPABASE_ANON_KEY, SUPABASE_URL, FakeSupabase  # noqa: E402


@pytest.fixture(autouse=True)
def _isolated_home(tmp_path_factory: pytest.TempPathFactory, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Give each test a fresh, empty home folder, so tests cannot see each other's files."""
    home = _fake_home(tmp_path_factory.mktemp("home"))
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    for name in _PSH_ENV:
        monkeypatch.delenv(name, raising=False)
    return home


@pytest.fixture(autouse=True)
def _release_test_file_io_contexts(monkeypatch: pytest.MonkeyPatch):
    """Release aiofile's real backend when each test's loops finish.

    aiofile 3.9 keeps loops in its context cache and finalizer closures. Waiting
    for loop GC therefore retains native Linux AIO slots (or macOS threads)
    across hundreds of function-scoped test loops. Own those finalizers here;
    production's backend and file operations still run unchanged.
    """
    from aiofile import aio

    existing = set(aio.DEFAULT_CONTEXT_STORE)
    finalizers = []
    monkeypatch.setattr(aio, "finalize", lambda _loop, finish: finalizers.append(finish))
    yield
    try:
        for finish in finalizers:
            finish()
    finally:
        for loop in set(aio.DEFAULT_CONTEXT_STORE) - existing:
            aio.DEFAULT_CONTEXT_STORE.pop(loop)
        finalizers.clear()


@pytest.fixture
async def tmp_db(tmp_path: Path) -> aiosqlite.Connection:
    """Temporary SQLite DB (legacy aiosqlite connection, schema created)."""
    db_path = tmp_path / "test.db"
    engine, _ = await init_db(db_path, dev_mode=True)
    await engine.dispose()
    db = await open_db(db_path)
    yield db
    await db.close()


@pytest.fixture
async def tmp_session_factory(tmp_path: Path):
    """Create a temporary SQLAlchemy session factory."""
    engine, factory = await init_db(tmp_path / "test.db", dev_mode=True)
    yield factory
    await engine.dispose()


@pytest.fixture
def outside_is_not_scratch(monkeypatch: pytest.MonkeyPatch) -> None:
    """Count the test's temporary directory as outside the workspace.

    Auto review lets a command write to scratch space such as /tmp without review.
    Where pytest's temporary directory is under /tmp, as on Linux CI, a test about
    a write that needs review would otherwise not get one.
    """
    from local_runtime.harness.auto_review import paths

    monkeypatch.setattr(paths, "_SCRATCH_ROOTS", ())


@pytest.fixture
def runtime_settings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> RuntimeSettings:
    """Runtime settings pointing to temporary paths."""
    monkeypatch.setenv("PSH_DATA_DIR", str(tmp_path / "data"))
    return RuntimeSettings(
        dev_mode=True,
        api_gateway_url="http://mock-gateway:8000",
        supabase_url=SUPABASE_URL,
        supabase_anon_key=SUPABASE_ANON_KEY,
        default_user_id="test-user",
        default_user_email=None,
        default_cwd=tmp_path,
        db_path=tmp_path / "test.db",
        lock_path=tmp_path / "runtime.lock",
        auth_path=tmp_path / "auth.json",
    )


@pytest.fixture
def fake_supabase(monkeypatch: pytest.MonkeyPatch) -> FakeSupabase:
    """Answer the Supabase Auth calls of every ``AuthFacade`` built afterwards."""
    fake = FakeSupabase()
    monkeypatch.setattr("local_runtime.auth.facade.make_http_client", fake.client_factory)
    return fake


@pytest.fixture
def runtime_events_app():
    """A fresh RuntimeEventApp with a per-test bus and dependency_overrides.

    Domain tests register a router, set ``app.dependency_overrides[provider] =
    fake`` to inject test doubles, then publish and assert effects.
    """
    from local_runtime.event_bus.app import RuntimeEventApp

    return RuntimeEventApp()
