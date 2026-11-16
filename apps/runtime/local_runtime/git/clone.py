"""Host-level GitLab clone and registration, shared by local and SSH clients."""

from __future__ import annotations

import base64
import os
import re
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import SplitResult, unquote, urlsplit, urlunsplit

import anyio
import anyio.from_thread
from starlette.concurrency import run_in_threadpool

from local_runtime.git.service import GitError, GitRepository, repository_locks, run_git, safe_error
from local_runtime.schemas.workspace import WorkspaceRow

if TYPE_CHECKING:
    from local_runtime.persistence.sql.workspace_store import WorkspaceStore


def project_path(value: str) -> str:
    value = value.strip().strip("/")
    if not value or any(
        not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]*", part) for part in value.split("/")
    ):
        raise ValueError("GitLab returned an invalid project path")
    return value


def clone_url(value: str, configured_url: str, project: str) -> str:
    def parse(raw: str) -> tuple[SplitResult, tuple[str, int]]:
        if re.search(r"[\x00-\x20\x7f\\]", raw) or re.search(r"%(?![a-fA-F0-9]{2})", raw):
            raise ValueError("GitLab returned an invalid clone URL")
        parsed = urlsplit(raw)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise ValueError("Only HTTP(S) GitLab clone URLs are supported")
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError("GitLab URL contains unsupported credentials or parameters")
        # Access port here so malformed authorities fail before a subprocess.
        authority = (
            parsed.hostname.lower(),
            parsed.port or (443 if parsed.scheme == "https" else 80),
        )
        return parsed, authority

    clone, clone_host = parse(value)
    configured, configured_host = parse(configured_url)
    if clone_host != configured_host or clone.scheme != configured.scheme:
        raise ValueError("The repository clone URL does not match the configured GitLab host")
    base = unquote(configured.path, errors="strict").strip("/")
    expected = f"{base}/{project}" if base else project
    actual = unquote(clone.path, errors="strict").strip("/").removesuffix(".git")
    if actual != expected or any(part in {".", ".."} for part in base.split("/")):
        raise ValueError(
            "The repository clone URL does not match the selected GitLab project or configured path"
        )
    return urlunsplit((clone.scheme, clone.netloc, clone.path, "", ""))


def credential_environment(url: str, token: str | None) -> dict[str, str]:
    if token is not None and (
        not token or any(ord(char) < 32 or ord(char) == 127 for char in token)
    ):
        raise ValueError("A valid GitLab token is required")
    # Command-scoped config is inherited by Git's HTTP helper, but is never
    # written to .git/config, URLs, command arguments or credential helpers.
    values = [
        ("http.followRedirects", "false"),
        ("credential.interactive", "false"),
        ("core.hooksPath", os.devnull),
    ]
    if token is not None:
        authorization = base64.b64encode(f"oauth2:{token}".encode()).decode()
        values.extend(
            [
                ("credential.helper", ""),
                ("http.extraHeader", ""),
                (f"http.{url}.extraHeader", f"Authorization: Basic {authorization}"),
            ]
        )
    env = {
        "GIT_CONFIG_COUNT": str(len(values)),
        "GIT_CONFIG_PARAMETERS": "",
        "GIT_ASKPASS": "",
        "SSH_ASKPASS": "",
    }
    for i, (key, value) in enumerate(values):
        env[f"GIT_CONFIG_KEY_{i}"] = key
        env[f"GIT_CONFIG_VALUE_{i}"] = value
    return env


def clone_root(value: str, home: Path) -> Path:
    value = value.strip()
    if not value or any(char in value for char in "\0\r\n"):
        raise ValueError("A valid clone location is required")
    if value == "~":
        root = home
    elif value.startswith("~/") or (os.name == "nt" and value.startswith("~\\")):
        root = home / value[2:]
    else:
        root = Path(value)
    if not root.is_absolute():
        raise ValueError("The clone location must be absolute or start with ~/")
    return root.resolve()


def redact_credentials(message: str, token: str | None) -> str:
    if token is None:
        return safe_error(message)
    encoded = base64.b64encode(f"oauth2:{token}".encode()).decode()
    return safe_error(message.replace(token, "[redacted]").replace(encoded, "[redacted]"))


def network_git(
    root: Path,
    args: list[str],
    url: str,
    token: str | None = None,
    *,
    allowed: tuple[int, ...] = (0,),
    timeout: float = 120,
) -> tuple[str, int]:
    secrets = (token, base64.b64encode(f"oauth2:{token}".encode()).decode()) if token else ()
    return run_git(
        root,
        args,
        extra_env=credential_environment(url, token),
        timeout=timeout,
        max_output=16 * 1024 * 1024,
        secret_values=secrets,
        allowed=allowed,
    )


def clone_repository(
    url: str, destination: Path, token: str | None, *, detach: bool = False
) -> GitRepository:
    """Create one owned clone. Partial or concurrently-written files are preserved."""
    with repository_locks.hold(destination):
        if destination.exists() or destination.is_symlink():
            raise GitError(f"A project already exists at {destination}")
        destination.parent.mkdir(parents=True, exist_ok=True)
        if destination.parent.resolve() != destination.parent:
            raise ValueError("Clone namespace contains a symlink")
        destination.mkdir()
        reservation = destination.stat()
        try:
            network_git(
                destination.parent, ["clone", "--", url, str(destination)], url, token, timeout=600
            )
            current = destination.lstat()
            if destination.is_symlink() or (current.st_dev, current.st_ino) != (
                reservation.st_dev,
                reservation.st_ino,
            ):
                raise GitError("Clone destination ownership changed during creation")
            repo = GitRepository(destination)
            if repo.root != destination:
                raise GitError("Clone did not produce the requested repository")
            if detach and repo.head_commit():
                repo.run(["-c", f"core.hooksPath={os.devnull}", "checkout", "--detach", "HEAD"])
            return repo
        except Exception as exc:
            try:
                current = destination.lstat()
                if (current.st_dev, current.st_ino) == (reservation.st_dev, reservation.st_ino):
                    destination.rmdir()
            except OSError:
                pass
            detail = redact_credentials(str(exc), token)
            if destination.exists() or destination.is_symlink():
                detail += f" Clone files were preserved at {destination}."
            raise GitError(detail) from None


class CloneLifecycle:
    def __init__(self, store: WorkspaceStore, home: Path | None = None) -> None:
        self.store = store
        self.home = home or Path.home()

    async def create(self, request: dict[str, Any]) -> dict[str, Any]:
        return await run_in_threadpool(self._create, request)

    async def _registrations(self) -> list[WorkspaceRow]:
        return await self.store.list(include_internal=True)

    def _create(self, request: dict[str, Any]) -> dict[str, Any]:
        project = project_path(request["projectPath"])
        url = clone_url(request["cloneUrl"], request["configuredGitlabUrl"], project)
        token = request["token"]
        credential_environment(url, token)  # Validate before any disk mutation.
        root = clone_root(request["cloneRoot"], self.home)
        destination = root.joinpath(*project.split("/"))
        # No common directory exists yet. Reserve and serialize by destination;
        # exclusive mkdir also arbitrates with other processes and Runtime instances.
        with repository_locks.hold(destination):
            if destination.exists() or destination.is_symlink():
                raise GitError(f"A project already exists at {destination}")
            rows = anyio.from_thread.run(self._registrations)
            if any(Path(row.workspace_root).resolve().is_relative_to(destination) for row in rows):
                raise GitError(f"A Runtime workspace is already registered at {destination}")
            repo = clone_repository(url, destination, token)
            with repository_locks.hold(repo.common_dir):
                try:
                    row = anyio.from_thread.run(self.store.upsert, str(destination))
                except Exception:
                    # Registration can fail after commit. Keep the successful clone
                    # in both cases, and let reopening reuse any committed row.
                    raise GitError(
                        f"Repository cloned at {destination}, but Runtime registration failed. Reopen that folder to register it."
                    ) from None
            return {"workspaceId": row.id, "workspaceRoot": row.workspace_root}
