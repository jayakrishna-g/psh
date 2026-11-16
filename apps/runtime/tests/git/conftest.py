import base64
import functools
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from git import Repo
from local_runtime.git.service import GitRepository, run_git


@pytest.fixture
def repo(tmp_path: Path):
    root = tmp_path / "repo"
    root.mkdir()
    with Repo.init(root, initial_branch="main") as repo:
        with repo.config_writer() as config:
            config.set_value("user", "name", "Git Runtime Test")
            config.set_value("user", "email", "runtime@example.test")
    return GitRepository(root)


@pytest.fixture
def gitlab(repo, tmp_path):
    (repo.root / "hello.py").write_text("print('hello')\n")
    repo.commit("initial", all_files=True)
    served = tmp_path / "http"
    bare = served / "group" / "project.git"
    bare.parent.mkdir(parents=True)
    run_git(tmp_path, ["clone", "--bare", "--", str(repo.root), str(bare)])
    run_git(bare, ["update-server-info"])
    token = "test-private-clone-credential"
    auth = "Basic " + base64.b64encode(f"oauth2:{token}".encode()).decode()
    requests = []
    redirect = []

    class Handler(SimpleHTTPRequestHandler):
        def do_GET(self):
            requests.append((self.path, self.headers.get("Authorization")))
            if redirect:
                self.send_response(302)
                self.send_header("Location", "/redirected")
                self.end_headers()
                return
            if self.headers.get("Authorization") != auth:
                self.send_response(401)
                self.end_headers()
                return
            super().do_GET()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(
        ("127.0.0.1", 0), functools.partial(Handler, directory=str(served))
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{server.server_port}"
    request = {
        "configuredGitlabUrl": url,
        "cloneUrl": url + "/group/project.git",
        "projectPath": "group/project",
        "cloneRoot": str(tmp_path / "Code"),
        "token": token,
    }
    yield request, requests, redirect
    server.shutdown()
    server.server_close()
    thread.join(timeout=3)
