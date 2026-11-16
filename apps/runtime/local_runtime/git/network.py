"""Use Runtime GitLab credentials for the configured remote, without persisting them."""

from __future__ import annotations

import base64
from urllib.parse import unquote, urlsplit

from local_runtime.git.clone import clone_url, project_path
from local_runtime.git.service import GitRepository, run_git
from local_runtime.mr_hub.gitlab_pat_store import GitlabPatStore, get_gitlab_pat_store


def configured_token(url: str, store: GitlabPatStore) -> str | None:
    """Resolve a token only after matching protocol, authority and GitLab base path."""
    try:
        candidate = urlsplit(url)
        configured = store.get_gitlab_url()
        base = unquote(urlsplit(configured).path, errors="strict").strip("/")
        path = unquote(candidate.path, errors="strict").strip("/").removesuffix(".git")
        if base:
            if not path.startswith(base + "/"):
                return None
            path = path[len(base) + 1 :]
        clone_url(url, configured, project_path(path))
    except (ValueError, UnicodeError):
        return None
    return store.get_token()


def run_remote_git(
    repo: GitRepository, args: list[str], remote: str, *, push: bool = False
) -> tuple[str, int]:
    # get-url expands insteadOf/pushInsteadOf and selects pushurl when needed.
    # Scope each Authorization header to the actual destination, including
    # remotes with several push URLs. Other hosts keep their native credentials.
    urls = repo.run(["remote", "get-url", *(["--push"] if push else []), "--all", remote])[
        0
    ].splitlines()
    http_urls = [url for url in urls if url.startswith(("https://", "http://"))]
    if not http_urls:
        return repo.run(args, timeout=120)
    store = get_gitlab_pat_store()
    values = []
    secrets = []
    for url in http_urls:
        token = configured_token(url, store)
        if not token:
            continue
        if any(ord(char) < 32 or ord(char) == 127 for char in token):
            raise ValueError("A valid GitLab token is required")
        authorization = base64.b64encode(f"oauth2:{token}".encode()).decode()
        secrets.extend([token, authorization])
        values.extend(
            [
                (f"credential.{url}.helper", ""),
                (f"http.{url}.followRedirects", "false"),
                (f"http.{url}.extraHeader", ""),
                (f"http.{url}.extraHeader", f"Authorization: Basic {authorization}"),
            ]
        )
    if not values:
        return repo.run(args, timeout=120)
    env = {"GIT_CONFIG_COUNT": str(len(values)), "GIT_CONFIG_PARAMETERS": ""}
    for index, (key, value) in enumerate(values):
        env[f"GIT_CONFIG_KEY_{index}"] = key
        env[f"GIT_CONFIG_VALUE_{index}"] = value
    # Preserve normal Git hooks, SSH setup and credentials for other hosts.
    return run_git(repo.root, args, extra_env=env, secret_values=tuple(secrets), timeout=120)
