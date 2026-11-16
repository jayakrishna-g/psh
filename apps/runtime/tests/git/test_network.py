import base64
import os
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest
from local_runtime.git.network import configured_token
from local_runtime.git.service import GitError, run_git
from local_runtime.git.worktrees import GitWorktrees


@pytest.mark.parametrize(
    "url",
    [
        "https://another.test/gitlab/group/repo.git",
        "http://git.test/gitlab/group/repo.git",
        "https://git.test:444/gitlab/group/repo.git",
        "https://git.test/gitlab-other/group/repo.git",
        "https://git.test/group/repo.git",
        "https://user:password@git.test/gitlab/group/repo.git",
        "https://git.test/gitlab/group/repo.git?token=other",
        "https://git.test/gitlab/group/%2e%2e/repo.git",
    ],
)
def test_runtime_token_is_never_read_for_an_unmatched_remote(url):
    def unexpected():
        raise AssertionError("Token read before verifying the GitLab destination")

    store = SimpleNamespace(get_gitlab_url=lambda: "https://git.test/gitlab", get_token=unexpected)
    assert configured_token(url, store) is None


def test_runtime_token_matches_the_exact_gitlab_installation():
    store = SimpleNamespace(
        get_gitlab_url=lambda: "https://git.test/gitlab", get_token=lambda: "private"
    )
    assert configured_token("https://git.test:443/gitlab/group/repo.git", store) == "private"


@pytest.fixture
def http_git(repo, tmp_path, monkeypatch):
    served = tmp_path / "http"
    bare = served / "gitlab" / "group" / "repo.git"
    bare.parent.mkdir(parents=True)
    run_git(tmp_path, ["init", "--bare", str(bare)])
    run_git(bare, ["config", "http.receivepack", "true"])
    token = "private-runtime-push-test"
    header = "Basic " + base64.b64encode(f"oauth2:{token}".encode()).decode()
    requests = []
    redirect = []

    class Handler(BaseHTTPRequestHandler):
        def handle_git(self):
            requests.append((self.path, self.headers.get("Authorization")))
            if self.headers.get("Authorization") != header:
                self.send_response(401)
                self.send_header("WWW-Authenticate", 'Basic realm="Git test"')
                self.end_headers()
                return
            if redirect:
                self.send_response(302)
                self.send_header("Location", "/redirected")
                self.end_headers()
                return
            url = urlsplit(self.path)
            body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
            environment = {
                key: value for key, value in os.environ.items() if not key.startswith("GIT_")
            }
            environment.update(
                {
                    "GIT_PROJECT_ROOT": str(served),
                    "GIT_HTTP_EXPORT_ALL": "1",
                    "PATH_INFO": url.path,
                    "QUERY_STRING": url.query,
                    "REQUEST_METHOD": self.command,
                    "CONTENT_TYPE": self.headers.get("Content-Type", ""),
                    "CONTENT_LENGTH": str(len(body)),
                    "REMOTE_USER": "oauth2",
                    "REMOTE_ADDR": "127.0.0.1",
                }
            )
            backend = subprocess.run(
                ["git", "http-backend"],
                input=body,
                env=environment,
                capture_output=True,
                timeout=20,
                check=False,
            )
            if backend.returncode:
                raise RuntimeError(
                    "Git HTTP fixture failed: " + backend.stderr.decode(errors="replace")
                )
            headers, _, data = backend.stdout.partition(b"\r\n\r\n")
            pairs = [line.decode().split(":", 1) for line in headers.split(b"\r\n") if b":" in line]
            status = next(
                (int(value.strip().split()[0]) for key, value in pairs if key.lower() == "status"),
                200,
            )
            self.send_response(status)
            for key, value in pairs:
                if key.lower() != "status":
                    self.send_header(key, value.strip())
            self.end_headers()
            self.wfile.write(data)

        do_GET = handle_git
        do_POST = handle_git

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{server.server_port}/gitlab"
    url = base + "/group/repo.git"
    store = SimpleNamespace(get_gitlab_url=lambda: base, get_token=lambda: token)
    monkeypatch.setattr("local_runtime.git.network.get_gitlab_pat_store", lambda: store)
    repo.run(["remote", "add", "origin", url])
    (repo.root / "file").write_text("seed\n")
    repo.commit("seed", all_files=True)
    yield bare, url, token, requests, header, redirect, store
    server.shutdown()
    server.server_close()
    thread.join(timeout=3)


def test_push_and_worktree_fetch_use_runtime_pat_without_storing_it(repo, http_git, tmp_path):
    bare, url, token, requests, header, _, _ = http_git
    hook = repo.git_dir / "hooks" / "pre-push"
    hook.write_text("#!/bin/sh\nprintf invoked > .git/push-hook-ran\n", newline="\n")
    hook.chmod(0o700)
    repo.push()
    assert (repo.git_dir / "push-hook-ran").read_text() == "invoked"
    assert run_git(bare, ["rev-parse", "refs/heads/main"])[0].strip() == repo.head_commit()
    assert repo.identity()["upstream"] == {"remote": "origin", "branch": "main"}
    assert repo.run(["remote", "get-url", "origin"])[0].strip() == url
    config = repo.run(["config", "--local", "--list"])[0]
    assert token not in config
    assert header.split()[1] not in config
    run_git(bare, ["update-ref", "refs/heads/remote-feature", repo.head_commit()])
    result = GitWorktrees(repo, tmp_path / "home").create_workspace_tree(
        {
            "workspaceName": "Fetched",
            "branchName": "remote-feature",
            "baseRef": "origin/remote-feature",
            "fetchRemote": "origin",
        }
    )
    assert result["branch"] == "remote-feature"
    assert requests and all(auth == header for _, auth in requests)
    assert any("git-receive-pack" in path for path, _ in requests)
    assert any("git-upload-pack" in path for path, _ in requests)


def test_runtime_pat_push_disables_redirects_and_keeps_remote_config(repo, http_git):
    _, url, token, requests, _, redirect, _ = http_git
    redirect.append(True)
    with pytest.raises(GitError) as failure:
        repo.push()
    assert token not in str(failure.value)
    assert all("/redirected" not in path for path, _ in requests)
    assert repo.run(["remote", "get-url", "origin"])[0].strip() == url


def test_effective_push_url_is_checked_before_reading_runtime_token(repo, http_git):
    bare, _, _, requests, _, _, store = http_git
    repo.run(["remote", "set-url", "--push", "origin", str(bare)])

    def unexpected():
        raise AssertionError("Local push destination must not receive a Runtime PAT")

    store.get_token = unexpected
    repo.push()
    assert requests == []
    assert run_git(bare, ["rev-parse", "refs/heads/main"])[0].strip() == repo.head_commit()
