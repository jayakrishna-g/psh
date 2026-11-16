"""Git authority shared by workspace APIs, repository discovery and worktrees.

GitPython discovers repository topology. Explicit Git commands implement domain
operations; no command/argument execution interface is exposed over the API.
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from collections.abc import Generator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import unquote, urlsplit, urlunsplit

MAX_OUTPUT = 8 * 1024 * 1024
MAX_PATCH = 800_000
MAX_INPUT = 5 * 1024 * 1024
MANAGEMENT_GIT_ENV = {"GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": ""}


class GitError(Exception):
    """A bounded, credential-sanitized error suitable for the client."""


class NotRepositoryError(GitError):
    pass


class GitUnavailableError(GitError):
    def __init__(self) -> None:
        super().__init__(
            "Git is unavailable on the Runtime host. Install Git and make it available on PATH, then retry."
        )


def safe_error(value: str) -> str:
    value = re.sub(r"(https?://)[^\s/@]+(?::[^\s/@]*)?@", r"\1", value)
    return re.sub(r"glpat-[A-Za-z0-9_-]+", "[redacted]", value)[:2000]


def normalize_remote(name: str, value: str) -> dict[str, str] | None:
    name, value = name.strip(), value.strip()
    if not name or not value:
        return None
    scp = re.fullmatch(r"(?:(?P<user>[^@/:\s]+)@)?(?P<host>[^/:\s]+):(?P<path>.+)", value)
    if scp and "://" not in value:
        # Windows drive paths are local paths, not network remotes.
        if len(scp["host"]) == 1 or scp["path"].startswith(("\\", ":")):
            return None
        host = scp["host"].lower()
        project = re.sub(r"\.git$", "", unquote(scp["path"]).strip("/"), flags=re.I)
        url = f"{host}:{project}.git"
    else:
        try:
            parsed = urlsplit(value)
            if parsed.scheme not in {"http", "https", "ssh", "git"} or not parsed.hostname:
                return None
            host = parsed.hostname.lower()
            if ":" in host:
                host = f"[{host}]"
            default_port = {"http": 80, "https": 443}.get(parsed.scheme)
            if parsed.port is not None and parsed.port != default_port:
                host += f":{parsed.port}"
            project = re.sub(r"\.git$", "", unquote(parsed.path).strip("/"), flags=re.I)
            url = urlunsplit((parsed.scheme, host, f"/{project}.git", "", ""))
        except ValueError:
            return None
    if not project or any(ord(c) < 32 for c in project):
        return None
    return {"name": name, "url": url, "host": host, "projectPath": project}


class RepositoryLocks:
    """One lock per common directory, released when no callers retain it."""

    def __init__(self) -> None:
        self._guard = threading.Lock()
        self._entries: dict[str, tuple[Any, int]] = {}

    @contextmanager
    def hold(self, common_dir: Path) -> Generator[None]:
        key = os.path.normcase(str(common_dir.resolve()))
        with self._guard:
            lock, count = self._entries.get(key, (threading.RLock(), 0))
            self._entries[key] = (lock, count + 1)
        try:
            with lock:
                yield
        finally:
            with self._guard:
                _, count = self._entries[key]
                if count == 1:
                    del self._entries[key]
                else:
                    self._entries[key] = (lock, count - 1)


repository_locks = RepositoryLocks()


def run_program(
    root: Path,
    command: list[str],
    *,
    input_text: str | None = None,
    allowed: tuple[int, ...] = (0,),
    timeout: float = 15,
    max_output: int = MAX_OUTPUT,
    extra_env: dict[str, str] | None = None,
    merge_stderr: bool = False,
    secret_values: tuple[str, ...] = (),
) -> tuple[str, int]:
    """Bound time, stdout and stderr without buffering unlimited child output."""
    env = os.environ.copy()
    # Do not inherit tracing that can record ephemeral HTTP credentials.
    for key in list(env):
        if key.startswith("GIT_TRACE") or key == "GIT_CURL_VERBOSE":
            env.pop(key, None)
    for key in (
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    ):
        env.pop(key, None)
    env.update({"GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0", "LC_ALL": "C"})
    if extra_env:
        env.update(extra_env)
    data = input_text.encode("utf-8") if input_text is not None else b""
    if len(data) > MAX_INPUT:
        raise ValueError("Git input is too large")
    with (
        tempfile.TemporaryFile() as stdin,
        tempfile.TemporaryFile() as stdout,
        tempfile.TemporaryFile() as stderr,
    ):
        stdin.write(data)
        stdin.seek(0)
        try:
            process = subprocess.Popen(
                command,
                cwd=root,
                env=env,
                stdin=stdin,
                stdout=stdout,
                stderr=stderr,
                start_new_session=os.name != "nt",
            )
        except FileNotFoundError as exc:
            raise GitError(f"{command[0]} is not installed on the Runtime host") from exc
        deadline = time.monotonic() + timeout
        try:
            while process.poll() is None:
                if time.monotonic() >= deadline:
                    raise GitError("Git operation timed out")
                if (
                    os.fstat(stdout.fileno()).st_size + os.fstat(stderr.fileno()).st_size
                    > max_output
                ):
                    raise GitError("Git output exceeded the size limit")
                time.sleep(0.01)
        finally:
            if process.poll() is None:
                try:
                    if os.name != "nt":
                        try:
                            os.killpg(process.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        except PermissionError:
                            # Restricted hosts can reject process-group signals
                            # even for our child. Recheck an exit race, then stop
                            # the child directly without masking the limit error.
                            if process.poll() is None:
                                process.kill()
                    else:
                        process.kill()
                    process.wait(timeout=5)
                except (OSError, subprocess.TimeoutExpired) as exc:
                    raise GitError("Git subprocess could not be stopped") from exc
        if os.fstat(stdout.fileno()).st_size + os.fstat(stderr.fileno()).st_size > max_output:
            raise GitError("Git output exceeded the size limit")
        stdout.seek(0)
        stderr.seek(0)
        output = stdout.read(max_output).decode("utf-8", errors="replace")
        detail = stderr.read(max_output).decode("utf-8", errors="replace")
        if process.returncode not in allowed:
            for secret in secret_values:
                if secret:
                    detail = detail.replace(secret, "[redacted]")
            raise GitError(safe_error(detail.strip() or "Git operation failed"))
        return output + ("\n" + detail if merge_stderr and detail else ""), process.returncode


def run_git(root: Path, args: list[str], **kwargs: Any) -> tuple[str, int]:
    return run_program(root, ["git", "--no-pager", "--literal-pathspecs", *args], **kwargs)


def unquote_c_style(value: str) -> str:
    """Decode Git's C-quoted UTF-8 bytes (including octal escapes)."""
    if not value.startswith('"'):
        return value
    if not value.endswith('"') or len(value) < 2:
        raise GitError("Invalid quoted Git metadata")
    escapes = {
        b"a": b"\a",
        b"b": b"\b",
        b"t": b"\t",
        b"n": b"\n",
        b"v": b"\v",
        b"f": b"\f",
        b"r": b"\r",
        b'"': b'"',
        b"\\": b"\\",
    }

    def decode(match: re.Match[bytes]) -> bytes:
        token = match[1]
        if re.fullmatch(rb"[0-7]{3}", token):
            number = int(token, 8)
            if number <= 255:
                return bytes([number])
        if token in escapes:
            return escapes[token]
        raise GitError("Invalid escape in Git metadata")

    return re.sub(rb"\\([0-7]{3}|.)", decode, value[1:-1].encode("utf-8")).decode(
        "utf-8", errors="replace"
    )


def patch_paths(patch: str) -> set[str]:
    """Repository paths a unified diff touches; rename/copy headers are refused."""
    paths: set[str] = set()
    for line in patch.splitlines():
        if line.startswith(("rename from ", "rename to ", "copy from ", "copy to ")):
            raise ValueError("Renamed or copied files must be staged or unstaged as whole files")
        if not line.startswith(("--- ", "+++ ")):
            continue
        # Git appends a tab after names containing spaces and C-quotes special ones.
        value = unquote_c_style(line[4:].rstrip("\t"))
        if value == "/dev/null":
            continue
        if value[:2] in {"a/", "b/"}:
            value = value[2:]
        paths.add(value)
    return paths


def valid_ref(value: str) -> str:
    if (
        not value
        or len(value) > 255
        or value.startswith("-")
        or value.endswith(("/", "."))
        or any(part.startswith(".") or part.endswith(".lock") for part in value.split("/"))
        or any(part in value for part in ("..", "//", "@{"))
        or re.search(r"[\x00-\x20\x7f~^:?*\[\]\\]", value)
    ):
        raise ValueError("Invalid Git ref")
    return value


class GitRepository:
    def __init__(
        self,
        path: str | Path,
        *,
        workspace_root: str | Path | None = None,
        management_only: bool = False,
    ) -> None:
        """Open the repository containing ``path``.

        ``workspace_root`` is the registered workspace the caller works in; it
        defaults to ``path``. ``workspacePath`` values in status output are
        relative to it so Explorer and annotations resolve nested repositories
        against the workspace, not against the selected repository root.
        """
        # GitPython initializes its executable on import. Git is optional for
        # Runtime startup, and direct commands below require it on PATH too.
        if shutil.which("git") is None:
            raise GitUnavailableError()
        try:
            from git import InvalidGitRepositoryError, NoSuchPathError, Repo
        except ImportError as exc:
            raise GitUnavailableError() from exc
        self.management_only = management_only
        self.management_filters_skipped = False
        start = Path(path).resolve(strict=True)
        self.workspace_root = (
            Path(workspace_root).resolve(strict=True) if workspace_root is not None else start
        )
        try:
            with Repo(start, search_parent_directories=True) as repo:
                if repo.bare or repo.working_tree_dir is None:
                    raise NotRepositoryError("Workspace is not a Git worktree")
                self.root = Path(repo.working_tree_dir).resolve()
                self.git_dir = Path(repo.git_dir).resolve()
                self.common_dir = Path(repo.common_dir).resolve()
        except (InvalidGitRepositoryError, NoSuchPathError) as exc:
            raise NotRepositoryError("Workspace is not a Git repository") from exc

    def run(
        self, args: list[str], *, management_context: GitRepository | None = None, **kwargs: Any
    ) -> tuple[str, int]:
        if self.management_only:
            options = self._management_options()
            if management_context is not None:
                if (
                    not management_context.management_only
                    or management_context.common_dir != self.common_dir
                ):
                    raise GitError("Invalid management checkout context")
                options.extend(management_context._management_options())
                if sum(len(value.encode("utf-8")) for value in options) > 8192:
                    raise GitError("Project filter configuration exceeds the management limit")
            args = [*options, *args]
            # Missing objects fail locally rather than invoking project-defined
            # transports/credential helpers. Empty protocol whitelist also fails
            # closed on Git versions that ignore the no-lazy-fetch advisory flag.
            kwargs["extra_env"] = {**(kwargs.get("extra_env") or {}), **MANAGEMENT_GIT_ENV}
        return run_git(self.root, args, **kwargs)

    def _management_options(self) -> list[str]:
        """Command-local suppression; never rewrite user/project configuration.

        Config names are probed before every command under the lifecycle lock.
        This assumes other processes do not rewrite Git config between the probe
        and command; Git's common-directory lock coordinates Runtime callers,
        not independent tools editing configuration on disk.
        """
        options = [
            "-c",
            f"core.hooksPath={os.devnull}",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "submodule.recurse=false",
        ]
        names, code = run_git(
            self.root,
            [
                *options,
                "config",
                "--null",
                "--name-only",
                "--get-regexp",
                r"^filter\..*\.(clean|smudge|process|required)$",
            ],
            allowed=(0, 1),
            timeout=5,
            max_output=16 * 1024,
            extra_env=MANAGEMENT_GIT_ENV,
        )
        if code == 1 and not names:
            return options
        if code != 0 or not names.endswith("\0") or "\ufffd" in names:
            raise GitError("Project filter configuration is unavailable for management")
        drivers = set()
        for name in names.removesuffix("\0").split("\0"):
            match = re.fullmatch(r"filter\.(.+)\.(clean|smudge|process|required)", name, re.S)
            if match is None:
                raise GitError("Project filter configuration is unavailable for management")
            drivers.add(match[1])
            if len(drivers) > 64:
                raise GitError("Project filter configuration exceeds the management limit")
        for driver in sorted(drivers):
            for operation in ("clean", "smudge", "process"):
                options.extend(["-c", f"filter.{driver}.{operation}="])
            options.extend(["-c", f"filter.{driver}.required=false"])
        if sum(len(value.encode("utf-8")) for value in options) > 8192:
            raise GitError("Project filter configuration exceeds the management limit")
        self.management_filters_skipped = bool(drivers)
        return options

    def head_commit(self) -> str | None:
        value, code = self.run(["rev-parse", "--verify", "--quiet", "HEAD"], allowed=(0, 1))
        if code == 0:
            return value.strip()
        # Only an unborn symbolic branch is an empty repository. Broken refs
        # and detached HEAD corruption must remain errors.
        branch, _ = self.run(["symbolic-ref", "HEAD"])
        _, exists = self.run(["show-ref", "--verify", "--quiet", branch.strip()], allowed=(0, 1))
        if exists == 0:
            raise GitError("Repository HEAD could not be resolved")
        return None

    def _head(self) -> str:
        return (
            self.head_commit()
            or self.run(["hash-object", "-t", "tree", "--stdin"], input_text="")[0].strip()
        )

    def _path(self, value: str) -> str:
        path = PurePosixPath(value)
        if (
            not value
            or "\0" in value
            or "\\" in value
            or path.is_absolute()
            or re.match(r"^[A-Za-z]:", value)
            or ".." in path.parts
            or ".git" in path.parts
            or str(path) == "."
        ):
            raise ValueError("Expected a repository-relative file path")
        # A leaf symlink is itself a Git entry, but never follow a directory
        # symlink out of the registered repository during file operations.
        parent = (self.root / str(path)).parent.resolve()
        if not parent.is_relative_to(self.root):
            raise PermissionError("File path escapes the repository")
        return str(path)

    def identity(self) -> dict[str, Any]:
        branch, branch_code = self.run(
            ["symbolic-ref", "--quiet", "--short", "HEAD"], allowed=(0, 1)
        )
        upstream, upstream_code = self.run(
            ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
            allowed=(0, 128),
        )
        config, _ = self.run(
            ["config", "--null", "--get-regexp", r"^remote\..*\.url$"], allowed=(0, 1)
        )
        remotes: list[dict[str, str]] = []
        for record in config.split("\0"):
            key, _, value = record.partition("\n")
            if key.startswith("remote.") and key.endswith(".url"):
                remote = normalize_remote(key[7:-4], value)
                if remote and remote not in remotes:
                    remotes.append(remote)
        result: dict[str, Any] = {
            "repositoryId": hashlib.sha256(os.fsencode(self.common_dir)).hexdigest(),
            "root": str(self.root),
            "gitCommonDir": str(self.common_dir),
            "remotes": sorted(remotes, key=lambda item: (item["name"], item["url"])),
            "branch": branch.strip() if branch_code == 0 else None,
            "detached": branch_code != 0,
            "isWorktree": self.git_dir != self.common_dir,
            "inspectedAt": datetime.now(UTC).isoformat(),
        }
        if upstream_code == 0 and "/" in upstream.strip():
            remote, name = upstream.strip().split("/", 1)
            result["upstream"] = {"remote": remote, "branch": name}
        return result

    def status(
        self, include_ignored: bool = False, *, include_diff_stats: bool = True
    ) -> dict[str, Any]:
        args = ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]
        if self.management_only:
            # Report gitlink/HEAD changes without launching child working-copy
            # status, which can run filters unknown to the parent config.
            args.append("--ignore-submodules=dirty")
        if include_ignored:
            args.append("--ignored=matching")
        raw, _ = self.run(args)
        result: dict[str, Any] = {
            "is_repo": True,
            "branch": "HEAD",
            "upstream": None,
            "ahead": 0,
            "behind": 0,
            "hasUpstream": False,
            "files": [],
        }
        records = iter(raw.split("\0"))
        for record in records:
            if record.startswith("# branch.head "):
                branch = record[14:]
                result["branch"] = "HEAD" if branch == "(detached)" else branch
            elif record.startswith("# branch.upstream "):
                result.update(upstream=record[18:], hasUpstream=True)
            elif record.startswith("# branch.ab "):
                ahead, behind = record[12:].split()
                result.update(ahead=int(ahead), behind=abs(int(behind)))
            elif record[:2] in {"1 ", "2 ", "u "}:
                kind = record[0]
                parts = record.split(" ", {"1": 8, "2": 9, "u": 10}[kind])
                xy, path = parts[1], parts[-1]
                x, y = (c if c != "." else " " for c in xy)
                file = self._file(path, x, y, kind == "u")
                if kind == "2":
                    file["old_path"] = next(records)
                result["files"].append(file)
            elif record[:2] in {"? ", "! "}:
                result["files"].append(self._file(record[2:], record[0], record[0]))
        for file in result["files"]:
            absolute = self.root / file["path"]
            file["workspacePath"] = (
                absolute.relative_to(self.workspace_root).as_posix()
                if absolute.is_relative_to(self.workspace_root)
                else None
            )
        if self.management_only:
            staged, _ = self.run(["ls-files", "--stage", "-z"])
            submodules = {
                entry.partition("\t")[2]
                for entry in staged.split("\0")
                if entry.startswith("160000 ")
            }
            if submodules:
                result["submodulesUninspected"] = len(submodules)
        if include_diff_stats and not self.management_only and result["files"]:
            result["diffStats"] = self.diff_stats()
        return result

    @staticmethod
    def _file(path: str, x: str, y: str, conflict: bool = False) -> dict[str, Any]:
        untracked = x in {"?", "!"}
        status = "U" if conflict else "?" if untracked else x if x != " " else y
        return {
            "path": path,
            "status": status if status in {"M", "A", "D", "R", "U", "?"} else "M",
            "indexStatus": x,
            "workingTreeStatus": y,
            "staged": not untracked and x != " ",
            "unstaged": untracked or y != " ",
            "conflicted": conflict,
        }

    def diff_stats(self) -> dict[str, int]:
        raw, _ = self.run(["diff", "--shortstat", self._head()])
        additions = re.search(r"(\d+) insertions?", raw)
        deletions = re.search(r"(\d+) deletions?", raw)
        return {
            "additions": int(additions[1]) if additions else 0,
            "deletions": int(deletions[1]) if deletions else 0,
        }

    def branches(self) -> dict[str, Any]:
        current, _ = self.run(["symbolic-ref", "--quiet", "--short", "HEAD"], allowed=(0, 1))
        local, _ = self.run(["for-each-ref", "--format=%(refname:short)", "refs/heads"])
        refs, _ = self.run(
            ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/remotes"]
        )
        return {
            "current": current.strip() or "HEAD",
            "branches": sorted(set(local.splitlines())),
            "comparisonRefs": sorted(
                ref
                for ref in set(refs.splitlines())
                if ref != current.strip() and not ref.endswith("/HEAD")
            ),
        }

    def log(self, count: int = 10) -> list[dict[str, str]]:
        if not 1 <= count <= 200:
            raise ValueError("Invalid commit count")
        if self.head_commit() is None:
            return []
        raw, _ = self.run(["log", f"--max-count={count}", "--format=%H%x00%s%x00%an%x00%aI%x00"])
        fields = raw.split("\0")
        return [
            {
                "hash": fields[i].strip()[:8],
                "message": fields[i + 1],
                "author": fields[i + 2],
                "date": fields[i + 3],
            }
            for i in range(0, len(fields) - 3, 4)
        ]

    def _auto_graph_revisions(self, head: str) -> list[str]:
        revisions = [head]
        branch, code = self.run(["symbolic-ref", "--quiet", "--short", "HEAD"], allowed=(0, 1))
        if code:
            return revisions

        def resolve(ref: str) -> str | None:
            value, code = self.run(
                ["rev-parse", "--verify", "--quiet", ref + "^{commit}"], allowed=(0, 1, 128)
            )
            return value.strip() if code == 0 else None

        upstream = resolve("@{upstream}")
        if upstream and upstream not in revisions:
            revisions.append(upstream)
        remote, _ = self.run(["config", "--get", f"branch.{branch.strip()}.remote"], allowed=(0, 1))
        remote = remote.strip() or "origin"
        # Prefer the remote's advertised default branch. Conventional names are
        # a local-only fallback; discovery never contacts the remote.
        candidates = (
            [f"refs/remotes/{remote}/{name}" for name in ("HEAD", "main", "master")]
            if remote != "."
            else []
        ) + ["refs/heads/main", "refs/heads/master"]
        for candidate in candidates:
            base = resolve(candidate)
            if base is None:
                continue
            _, related = self.run(["merge-base", head, base], allowed=(0, 1))
            if related == 0:
                if base not in revisions:
                    revisions.append(base)
                break
        return revisions

    def graph(self, count: int = 100, skip: int = 0, scope: str = "auto") -> dict[str, Any]:
        if scope not in {"auto", "all"}:
            raise ValueError("Invalid history scope")
        if not 1 <= count <= 200 or not 0 <= skip <= 10000:
            raise ValueError("Invalid history page")
        head = self.head_commit()
        refs_raw, _ = self.run(
            ["for-each-ref", "--format=%(objectname)%00%(*objectname)%00%(refname:short)"]
        )
        refs: dict[str, list[str]] = {}
        for line in refs_raw.splitlines():
            sha, peeled, name = line.split("\0", 2)
            refs.setdefault(peeled or sha, []).append(name)
        if head is None and (scope == "auto" or not refs):
            return {"commits": [], "hasMore": False}
        if scope == "all":
            revisions = ["--all", *([head] if head else [])]
        elif head is None:
            raise ValueError(f"Unknown graph scope {scope!r}")
        else:
            revisions = self._auto_graph_revisions(head)
        raw, _ = self.run(
            [
                "log",
                *revisions,
                "--topo-order",
                f"--max-count={count + 1}",
                f"--skip={skip}",
                "--format=%H%x00%P%x00%an%x00%aI%x00%s%x00",
                "--",
            ]
        )
        fields = raw.split("\0")
        commits = [
            {
                "hash": fields[i].strip(),
                "parents": fields[i + 1].split(),
                "author": fields[i + 2],
                "date": fields[i + 3],
                "message": fields[i + 4],
                "refs": refs.get(fields[i].strip(), []),
                "isHead": fields[i].strip() == head,
            }
            for i in range(0, len(fields) - 4, 5)
        ]
        return {"commits": commits[:count], "hasMore": len(commits) > count}

    def file_patch(
        self,
        path: str,
        status: str,
        full_context: bool = False,
        ref: str = "HEAD",
        area: str = "all",
    ) -> dict[str, Any]:
        if area not in {"all", "staged", "unstaged"}:
            raise ValueError("Invalid diff area")
        path, ref = self._path(path), valid_ref(ref)
        context = "-U999999" if full_context else "-U3"
        if status == "?" and area != "staged":
            file = self.root / path
            if file.is_symlink() or not file.is_file():
                raise ValueError("Untracked diff requires a regular file")
            args = [
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "--no-index",
                context,
                "--",
                os.devnull,
                path,
            ]
            allowed = (0, 1)
        else:
            if ref == "HEAD":
                ref = self._head()
            args = [
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                context,
                *(["--cached", ref] if area == "staged" else [ref] if area == "all" else []),
                "--",
                path,
            ]
            allowed = (0,)
        raw, _ = self.run(args, allowed=allowed)
        size = len(raw.encode())
        return {
            "path": path,
            "patch": raw if size <= MAX_PATCH else "",
            "sizeBytes": size,
            "tooLarge": size > MAX_PATCH,
            "binary": "Binary files " in raw or "GIT binary patch" in raw,
        }

    def commit_files(self, commit: str) -> list[dict[str, str]]:
        revision, _ = self.run(["rev-parse", "--verify", valid_ref(commit) + "^{commit}"])
        raw, _ = self.run(
            [
                "show",
                "--format=",
                "--root",
                "--first-parent",
                "--diff-merges=first-parent",
                "--name-status",
                "-z",
                "-M",
                revision.strip(),
                "--",
            ]
        )
        records = iter(raw.split("\0"))
        files = []
        for status in records:
            if not status:
                continue
            path = next(records)
            file = {"path": path, "status": status[0]}
            if status[0] in {"R", "C"}:
                file = {"path": next(records), "status": status[0], "oldPath": path}
            files.append(file)
        return files

    def commit_patch(self, commit: str, path: str | None = None) -> dict[str, Any]:
        commit = valid_ref(commit)
        revision, _ = self.run(["rev-parse", "--verify", commit + "^{commit}"])
        paths = []
        if path is not None:
            file = next(
                (file for file in self.commit_files(revision.strip()) if file["path"] == path), None
            )
            if file is None:
                raise ValueError("File is not changed in this commit")
            paths = [path]
            if file.get("oldPath"):
                paths.append(file["oldPath"])
        raw, _ = self.run(
            [
                "show",
                "--format=",
                "--root",
                "--first-parent",
                "--diff-merges=first-parent",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "-M",
                revision.strip(),
                "--",
                *paths,
            ]
        )
        size = len(raw.encode())
        return {
            "patch": raw if size <= MAX_PATCH else "",
            "sizeBytes": size,
            "tooLarge": size > MAX_PATCH,
            "fileCount": len(re.findall(r"^diff --git ", raw, re.M)),
        }

    def all_changes_patch(self) -> dict[str, Any]:
        raw, _ = self.run(["diff", "--no-ext-diff", "--no-textconv", "--no-color", self._head()])
        size = len(raw.encode())
        return {
            "patch": raw if size <= 2_000_000 else "",
            "sizeBytes": size,
            "tooLarge": size > 2_000_000,
            "fileCount": len(re.findall(r"^diff --git ", raw, re.M)),
        }

    def stage(self, files: list[str]) -> None:
        paths = [self._path(path) for path in files]
        if paths:
            with repository_locks.hold(self.common_dir):
                self.run(["add", "--", *paths], timeout=30)

    def unstage(self, files: list[str]) -> None:
        paths = [self._path(path) for path in files]
        if paths:
            with repository_locks.hold(self.common_dir):
                # A rename is one UI entry but two index paths. Restoring only
                # its destination would leave the source deletion staged.
                selected = set(paths)
                for file in self.status()["files"]:
                    if file["path"] in selected and file.get("old_path"):
                        paths.append(self._path(file["old_path"]))
                paths = list(dict.fromkeys(paths))
                if self.head_commit() is None:
                    self.run(["rm", "--cached", "--", *paths])
                else:
                    self.run(["restore", "--staged", "--", *paths])

    def discard(self, files: list[dict[str, str]], area: str = "all") -> None:
        if area not in {"all", "unstaged"}:
            raise ValueError("Invalid discard area")
        paths = [(self._path(file["path"]), file["status"]) for file in files]
        with repository_locks.hold(self.common_dir):
            # Re-read classification rather than trusting stale UI metadata.
            state = {file["path"]: file for file in self.status()["files"]}
            if any(path not in state or state[path]["status"] != status for path, status in paths):
                raise GitError("Git status changed; refresh before discarding")
            tracked = [path for path, status in paths if status != "?"]
            if area == "all":
                # A staged rename represents both a deletion and an addition.
                tracked.extend(
                    self._path(state[path]["old_path"])
                    for path, _ in paths
                    if state[path].get("old_path")
                )
                tracked = list(dict.fromkeys(tracked))
            untracked = [path for path, status in paths if status == "?"]
            if tracked:
                if area == "all" and self.head_commit() is None:
                    raise GitError("Cannot discard staged files before the first commit")
                self.run(
                    [
                        "restore",
                        *(["--source=HEAD", "--staged"] if area == "all" else []),
                        "--worktree",
                        "--",
                        *tracked,
                    ]
                )
            if untracked:
                self.run(["clean", "-f", "--", *untracked])

    def stage_hunk(self, patch: str, reverse: bool = False) -> None:
        if not patch.strip():
            raise ValueError("Patch is required")
        paths = {self._path(path) for path in patch_paths(patch)}
        with repository_locks.hold(self.common_dir):
            # A pathspec-limited diff of a staged rename looks like a plain
            # addition. Applying part of it in reverse would drop the destination
            # while the source deletion stays staged; renames move as whole files.
            renamed: set[str] = set()
            for file in self.status()["files"]:
                if file.get("old_path"):
                    renamed.update((file["path"], file["old_path"]))
            if paths & renamed:
                raise ValueError("Renamed files must be staged or unstaged as whole files")
            self.run(
                ["apply", "--cached", "--unidiff-zero", *(["--reverse"] if reverse else [])],
                input_text=patch,
            )

    def commit(self, message: str, files: list[str] | None = None, all_files: bool = False) -> str:
        message = message.strip()
        if not message or len(message) > 100_000:
            raise ValueError("Commit message is required and must fit within 100000 characters")
        with repository_locks.hold(self.common_dir):
            if all_files:
                self.run(["add", "-A"])
            elif files:
                self.stage(files)
            self.run(["commit", "-m", message], timeout=60)
            return self.run(["rev-parse", "--short=12", "HEAD"])[0].strip()

    def checkout(self, branch: str) -> None:
        branch = valid_ref(branch)
        with repository_locks.hold(self.common_dir):
            self.run(["switch", branch], timeout=30)

    def create_branch(self, branch: str, base_ref: str = "HEAD", checkout: bool = False) -> None:
        branch, base_ref = valid_ref(branch), valid_ref(base_ref)
        with repository_locks.hold(self.common_dir):
            self.run(["check-ref-format", "--branch", branch])
            self.run(
                ["switch", "-c", branch, base_ref] if checkout else ["branch", branch, base_ref],
                timeout=30,
            )

    def push(
        self, remote: str = "origin", branch: str | None = None, set_upstream: bool = False
    ) -> None:
        remote = valid_ref(remote)
        with repository_locks.hold(self.common_dir):
            remotes, _ = self.run(["remote"])
            if remote not in remotes.splitlines():
                raise ValueError("Unknown Git remote")
            status = self.status()
            branch = valid_ref(branch or status["branch"])
            if branch == "HEAD":
                raise ValueError("Checkout a branch before pushing")
            args = ["push"]
            if set_upstream or not status["hasUpstream"]:
                args.append("--set-upstream")
            from local_runtime.git.network import run_remote_git

            run_remote_git(self, [*args, remote, branch], remote, push=True)

    def fetch(self, remote: str = "origin") -> None:
        remote = valid_ref(remote)
        with repository_locks.hold(self.common_dir):
            if remote not in self.run(["remote"])[0].splitlines():
                raise ValueError("Unknown Git remote")
            from local_runtime.git.network import run_remote_git

            run_remote_git(self, ["fetch", remote], remote)

    def pull(self) -> None:
        with repository_locks.hold(self.common_dir):
            state = self.status()
            if state["files"]:
                raise GitError("Commit or stash local changes before pulling")
            upstream = self.identity().get("upstream")
            if not upstream:
                raise GitError("Publish this branch or configure an upstream before pulling")
            from local_runtime.git.network import run_remote_git

            remote = valid_ref(upstream["remote"])
            branch = valid_ref(upstream["branch"])
            run_remote_git(self, ["pull", "--ff-only", "--no-rebase", remote, branch], remote)
