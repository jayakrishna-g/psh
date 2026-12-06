"""A missing optional host tool must not prevent Runtime routes from loading."""

import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request

import pytest
from tests.runtime._deadlines import budget


@pytest.mark.parametrize("unusable_executable", [False, True])
def test_runtime_routes_load_without_git_and_git_requests_fail_clearly(
    tmp_path, unusable_executable
):
    if unusable_executable:
        if os.name == "nt":
            # Windows ignores extensionless shell scripts during executable
            # discovery. A Python launcher named git.exe is discoverable but
            # cannot execute Git's `version` command.
            executable = tmp_path / "git.exe"
            shutil.copy2(sys.executable, executable)
        else:
            executable = tmp_path / "git"
            executable.write_text("#!/bin/sh\nexit 1\n")
            executable.chmod(0o755)
    assert (shutil.which("git", path=str(tmp_path)) is not None) == unusable_executable
    env = dict(os.environ, PATH=str(tmp_path))
    env.pop("GIT_PYTHON_REFRESH", None)
    env.pop("GIT_PYTHON_GIT_EXECUTABLE", None)
    (tmp_path / "note.txt").write_text("Files remain available without Git", encoding="utf-8")
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            """
from local_runtime.git.http_router import router, perform
import local_runtime.main
from local_runtime.git.service import GitRepository
from local_runtime.filesystem.http_router import router as filesystem_router
from local_runtime.deps import get_workspace_store, require_auth_token
from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient
from types import SimpleNamespace
import sys
assert router.routes
try:
    perform(GitRepository, '.')
except HTTPException as exc:
    assert exc.status_code == 503, exc
    assert 'Git' in exc.detail and 'install' in exc.detail.lower(), exc.detail
else:
    raise AssertionError('Git operations must report the missing executable')

class Store:
    async def get(self, workspace_id):
        return SimpleNamespace(workspace_root=sys.argv[1])

app = FastAPI()
app.state.expected_auth_token = 'missing-git-test-token'
app.dependency_overrides[get_workspace_store] = Store
app.include_router(router, dependencies=[Depends(require_auth_token)])
app.include_router(filesystem_router, dependencies=[Depends(require_auth_token)])
with TestClient(app, headers={'Authorization': 'Bearer missing-git-test-token'}) as client:
    prefix = '/api/workspaces/test'
    response = client.get(prefix + '/git/status')
    assert response.status_code == 503, response.text
    response = client.get(prefix + '/git/repositories')
    if sys.argv[2] == 'missing':
        assert response.status_code == 200, response.text
        assert response.json() == {
            'repositories': [], 'truncated': False, 'errors': [], 'gitAvailable': False
        }
    else:
        assert response.status_code == 503, response.text
    response = client.get(prefix + '/filesystem/preview', params={'path': 'note.txt'})
    assert response.status_code == 200, response.text
    assert response.json()['content'] == 'Files remain available without Git'
""",
            str(tmp_path),
            "unusable" if unusable_executable else "missing",
        ],
        env=env,
        capture_output=True,
        text=True,
        # Importing the whole server takes seconds; parallel CI workers stretch it.
        timeout=budget(30),
    )
    assert result.returncode == 0, result.stderr


def test_runtime_process_becomes_healthy_without_git(tmp_path):
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    empty_path = tmp_path / "empty-path"
    empty_path.mkdir()
    env = dict(
        os.environ,
        PATH=str(empty_path),
        LOAD_INFRA_ENV="0",
        DEV_MODE="true",
        CAIRNLY_HOME=str(tmp_path / "home"),
        CAIRNLY_DATA_DIR=str(tmp_path / "data"),
        CAIRNLY_RUNTIME_HOME=str(tmp_path / "runtime"),
    )
    env.pop("GIT_PYTHON_REFRESH", None)
    env.pop("GIT_PYTHON_GIT_EXECUTABLE", None)
    with (tmp_path / "runtime.log").open("w+") as log:
        process = subprocess.Popen(
            [sys.executable, "-m", "local_runtime", "serve", "--port", str(port)],
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + budget(30)
            while time.monotonic() < deadline and process.poll() is None:
                try:
                    with urllib.request.urlopen(
                        f"http://127.0.0.1:{port}/health", timeout=1
                    ) as response:
                        assert response.status == 200
                    with urllib.request.urlopen(
                        f"http://127.0.0.1:{port}/ready", timeout=1
                    ) as response:
                        assert response.status == 200
                        return
                except OSError:
                    time.sleep(0.1)
            log.seek(0)
            pytest.fail(f"Runtime did not become healthy without Git:\n{log.read()}")
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
