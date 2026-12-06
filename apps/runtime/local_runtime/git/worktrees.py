"""Host-independent worktree validation and mutation primitives."""

from __future__ import annotations

import builtins
import hashlib
import os
import re
import stat
import tempfile
import unicodedata
import uuid
from pathlib import Path
from typing import Any

from local_runtime.git.service import (
    GitError,
    GitRepository,
    repository_locks,
    unquote_c_style,
    valid_ref,
)


def safe_segment(value: str) -> str:
    # Keep existing Desktop paths stable, including Unicode normalization and
    # the FNV-1a suffix used for long Windows-compatible leaves.
    value = unicodedata.normalize("NFKD", value)
    value = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "-", value).rstrip(". ")
    value = re.sub(r"-+", "-", value).strip("-.") or "worktree"
    if re.match(r"(?i)^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)", value):
        value = "_" + value
    encoded = value.encode("utf-8")
    if len(encoded) > 120:
        digest = 0xCBF29CE484222325
        for byte in encoded:
            digest = ((digest ^ byte) * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF
        suffix = "-" + f"{digest:016x}"[-12:]
        value = encoded[:107].decode("utf-8", errors="ignore").rstrip(". ") + suffix
    return value


# Windows path and handle queries can report one file's ID differently (128-bit
# ReFS IDs, network volumes), so there each kind is only compared with itself.
_PATH_AND_HANDLE_IDS_AGREE = os.name != "nt"


def read_worktree_id(marker: Path) -> str:
    """Read a regular identity file with bounded, replacement-aware descriptor IO."""
    try:
        before = marker.lstat()
    except FileNotFoundError:
        raise
    except OSError:
        raise GitError("Invalid worktree identity marker") from None
    if not stat.S_ISREG(before.st_mode) or not 64 <= before.st_size <= 66:
        raise GitError("Invalid worktree identity marker")

    def identity(value: os.stat_result) -> tuple[int, int, int]:
        return value.st_dev, value.st_ino, value.st_ctime_ns

    descriptor = None
    try:
        flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0)
        flags |= getattr(os, "O_BINARY", 0)
        descriptor = os.open(marker, flags)
        opened = os.fstat(descriptor)
        cross_check = _PATH_AND_HANDLE_IDS_AGREE
        if not stat.S_ISREG(opened.st_mode) or (cross_check and identity(opened) != identity(before)):
            raise GitError("Invalid worktree identity marker")
        value = os.read(descriptor, 66)
        after = os.fstat(descriptor)
        current = marker.lstat()
        if not (
            stat.S_ISREG(current.st_mode)
            and identity(after) == identity(opened)
            and identity(current) == identity(before)
            and (not cross_check or identity(after) == identity(current))
            and 64 <= after.st_size <= 66
            and re.fullmatch(rb"[0-9a-f]{64}(?:\r?\n)?", value)
        ):
            raise GitError("Invalid worktree identity marker")
        return value[:64].decode("ascii")
    except OSError:
        # Only a missing marker at the initial lstat is an enrollment candidate.
        # Removal/replacement after that boundary is invalid, never a fallback.
        raise GitError("Invalid worktree identity marker") from None
    finally:
        if descriptor is not None:
            os.close(descriptor)


def worktree_id(repo: GitRepository) -> str:
    """Anchor the incarnation in Git's administrative directory, not mutable ctime.

    Preserve the prior digest when enrolling existing worktrees. Git removes this
    marker together with the administrative directory when a worktree is removed.
    """
    marker = repo.git_dir / "cairnly-worktree-id"

    try:
        return read_worktree_id(marker)
    except FileNotFoundError:
        pass
    directory = repo.git_dir.stat()
    pointer = (repo.root / ".git").stat()
    legacy = hashlib.sha256(
        f"{repo.common_dir}:{repo.root}:{directory.st_dev}:{directory.st_ino}:{pointer.st_ctime_ns}".encode()
    ).hexdigest()
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", dir=repo.git_dir, prefix="cairnly-id-", delete=False
        ) as file:
            temporary = Path(file.name)
            file.write(legacy)
        try:
            # Publish a complete value without replacing a competing process's marker.
            os.link(temporary, marker)
        except FileExistsError:
            pass
        return read_worktree_id(marker)
    except OSError:
        # Read-only repositories retain the legacy projection; never prevent Git reads.
        return legacy
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)



def managed_worktrees_root(home: Path) -> Path:
    """Where Cairnly makes worktrees, one folder per repository: ``~/.cairnly-workspaces/worktrees``."""
    return home / ".cairnly-workspaces" / "worktrees"

class GitWorktrees:
    def __init__(self, repository: GitRepository, home: Path | None = None) -> None:
        self.repo = repository
        self.home = (home or Path.home()).resolve()

    def list(self) -> builtins.list[dict[str, Any]]:
        # Probe the option itself instead of assuming a version/vendor format.
        # Only a usage error triggers the Git < 2.36 fallback; IO errors propagate.
        raw, code = self.repo.run(["worktree", "list", "--porcelain", "-z"], allowed=(0, 129))
        legacy = code == 129
        if legacy:
            self._validate_legacy_paths()
            raw, _ = self.repo.run(["worktree", "list", "--porcelain"])
        entries: builtins.list[dict[str, Any]] = []
        # splitlines() also splits Unicode characters that are legal in paths.
        for record in raw.split("\n" if legacy else "\0"):
            key, _, value = record.partition(" ")
            if key == "worktree":
                entries.append(
                    {
                        # Git emits forward slashes on Windows; Runtime storage
                        # uses native resolved paths for workspace identity.
                        "path": str(Path(value).resolve()),
                        "head": None,
                        "branch": None,
                        "bare": False,
                        "detached": False,
                        "locked": False,
                        "prunable": False,
                    }
                )
            elif entries:
                current = entries[-1]
                if key == "HEAD":
                    current["head"] = value
                elif key == "branch":
                    current["branch"] = value.removeprefix("refs/heads/")
                elif key in {"bare", "detached", "locked", "prunable"}:
                    current[key] = True
                    if value and key in {"locked", "prunable"}:
                        current["lockReason" if key == "locked" else "pruneReason"] = (
                            unquote_c_style(value) if legacy else value
                        )
        return entries

    def prune(self) -> builtins.list[str]:
        """Drop registrations whose folders are gone, and report what went.

        ``worktree add`` refuses a path that is still registered even once the
        folder it names has been deleted -- "a missing but already registered
        worktree" -- and nothing here cleared that, so a checkout removed
        outside Cairnly made its own path unusable for good.

        Safe by construction rather than by care: git prunes only what it has
        itself marked prunable, which is exactly the registrations whose
        gitdir no longer resolves. A live worktree is never a candidate.

        ``-v`` reports on stderr, not stdout, so the report has to be merged
        in or this says nothing went while quietly pruning -- a log line
        claiming the opposite of what happened. Only the "Removing" lines are
        kept, because anything else git says there did not drop a thing.
        """
        with repository_locks.hold(self.repo.common_dir):
            output, _ = self.repo.run(["worktree", "prune", "-v"], merge_stderr=True)
        return [line.strip() for line in output.splitlines() if line.strip().startswith("Removing")]

    def _validate_legacy_paths(self) -> None:
        # Old Git prints paths verbatim, so embedded newlines cannot be parsed
        # unambiguously. Inspect its registration files before trusting records.
        # The main worktree is the first record even when this repository is a
        # linked worktree, so check its path alongside the registrations.
        paths = [str(self.repo.root), str(self.repo.common_dir.parent)]
        registrations = self.repo.common_dir / "worktrees"
        try:
            directories = list(registrations.iterdir())
        except FileNotFoundError:
            directories = []
        for directory in directories:
            if not directory.is_dir():
                continue
            try:
                paths.append((directory / "gitdir").read_text(encoding="utf-8").removesuffix("\n"))
            except FileNotFoundError:
                continue  # Prunable/incomplete registrations are still listable.
        if any("\n" in path or "\r" in path for path in paths):
            raise GitError(
                "A worktree path contains a line break; upgrade Git to 2.36 or newer to list it safely"
            )

    def destination(self, value: str) -> Path:
        if not value or "\0" in value or "\n" in value or "\r" in value:
            raise ValueError("Invalid worktree destination")
        if value == "~" or value.startswith("~/"):
            path = self.home / value[2:] if value != "~" else self.home
        else:
            path = Path(value)
        if not path.is_absolute():
            raise ValueError("Worktree location must be absolute or start with ~/")
        if path.is_symlink():
            raise ValueError("Worktree destination cannot be a symlink")
        path = path.resolve()
        if path == self.home or path == Path(path.anchor):
            raise ValueError("Worktree destination cannot be a home or filesystem root")
        if path.is_relative_to(self.repo.common_dir) or path.is_relative_to(self.repo.git_dir):
            raise ValueError("Worktree destination cannot be inside Git metadata")
        if path == self.repo.root or self.repo.root.is_relative_to(path):
            raise ValueError("Worktree destination cannot contain the source repository")
        return path

    def managed_path(self, workspace_name: str) -> Path:
        digest = hashlib.sha256(os.fsencode(self.repo.common_dir)).hexdigest()[:8]
        # The main worktree's path keeps nested worktree creation in one family.
        main = next((item for item in self.list() if not item["bare"]), None)
        name = Path(main["path"]).name if main else self.repo.root.name
        return (
            managed_worktrees_root(self.home)
            / safe_segment(f"{name}-{digest}")
            / safe_segment(workspace_name)
        )

    def create(
        self,
        path: str,
        branch: str | None = None,
        base_ref: str = "HEAD",
        *,
        existing_branch: bool = False,
        lock: bool = False,
        lock_reason: str | None = None,
    ) -> dict[str, Any]:
        destination = self.destination(path)
        base_ref = valid_ref(base_ref)
        if branch is not None:
            branch = valid_ref(branch)
            self.repo.run(["check-ref-format", "--branch", branch])
        with repository_locks.hold(self.repo.common_dir):
            if any(Path(item["path"]).resolve() == destination for item in self.list()):
                raise GitError("Worktree destination is already registered")
            if destination.exists():
                raise GitError("Worktree destination already exists")
            ref = branch if existing_branch and branch else base_ref
            head = self.repo.run(["rev-parse", "--verify", f"{ref}^{{commit}}"])[0].strip()
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.mkdir()
            reservation = destination.stat()
            owned_branch = False
            receipt = {
                "path": str(destination),
                "head": head,
                "branch": branch,
                "bare": False,
                "detached": branch is None,
                "locked": lock,
                "prunable": False,
                **({"lockReason": lock_reason} if lock_reason else {}),
            }
            try:
                if branch and not existing_branch:
                    self.repo.run(["update-ref", f"refs/heads/{branch}", head, "0" * len(head)])
                    owned_branch = True
                args = ["worktree", "add"]
                if self.repo.management_only:
                    # Destination gitdir/onbranch includes are only knowable
                    # after Git creates its administrative registration.
                    args.append("--no-checkout")
                    receipt["checkoutPending"] = True
                if lock:
                    args.append("--lock")
                    if lock_reason:
                        args.extend(["--reason", lock_reason])
                if branch is None:
                    args.append("--detach")
                args.extend(["--", str(destination), branch or head])
                self.repo.run(args, timeout=120)
                if self.repo.management_only:
                    self._management_checkout(destination, head, reservation)
                    receipt.pop("checkoutPending", None)
            except Exception as exc:
                try:
                    self.rollback(receipt, owned_branch, reservation)
                except Exception as cleanup:
                    raise GitError(
                        f"{exc} Worktree rollback was incomplete at {destination}: {cleanup}"
                    ) from exc
                raise
            # Once add succeeds, list enrichment cannot turn success into an
            # ambiguous failed creation whose owner never receives a receipt.
            try:
                return next(
                    item for item in self.list() if Path(item["path"]).resolve() == destination
                )
            except (GitError, StopIteration):
                return receipt

    def _management_checkout(self, destination: Path, head: str, reservation: os.stat_result) -> None:
        """Populate a complete checkout privately using destination-effective config."""
        target = GitRepository(destination, management_only=True)
        if target.common_dir != self.repo.common_dir or target.root != destination:
            raise GitError("Worktree ownership changed during checkout; preserving it")
        with tempfile.TemporaryDirectory(
            prefix=".cairnly-checkout-", dir=destination.parent
        ) as temporary:
            completed = Path(temporary)
            # read-tree populates index/files without resetting an attached or
            # explicitly reused branch. All filters are disabled in this actual
            # destination context, including conditional gitdir/onbranch config.
            target.run(
                ["--work-tree", str(completed), "read-tree", "--reset", "-u", head], timeout=120
            )
            self.repo.management_filters_skipped |= target.management_filters_skipped
            current = destination.lstat()
            if (
                (current.st_dev, current.st_ino) != (reservation.st_dev, reservation.st_ino)
                or not stat.S_ISDIR(current.st_mode)
                or {entry.name for entry in destination.iterdir()} != {".git"}
                or not stat.S_ISREG((destination / ".git").lstat().st_mode)
                or target.head_commit() != head
            ):
                raise GitError("Worktree changed during checkout; preserving it")
            completed.chmod(stat.S_IMODE(reservation.st_mode))
            (destination / ".git").rename(completed / ".git")
            destination.rmdir()  # Refuses any independently added files.
            completed.rename(destination)

    def rollback(
        self,
        receipt: dict[str, Any],
        owned_branch: bool,
        reservation: os.stat_result | None = None,
    ) -> None:
        destination = self.destination(receipt["path"])
        with repository_locks.hold(self.repo.common_dir):
            registered = next(
                (item for item in self.list() if Path(item["path"]).resolve() == destination), None
            )
            if registered:
                if any(
                    registered.get(key) != receipt.get(key)
                    for key in ("head", "branch", "lockReason")
                ):
                    raise GitError("Worktree ownership changed; preserving it")
                target = GitRepository(destination, management_only=self.repo.management_only)
                unpublished = bool(
                    self.repo.management_only
                    and receipt.get("checkoutPending")
                    and reservation is not None
                    and (destination.lstat().st_dev, destination.lstat().st_ino)
                    == (reservation.st_dev, reservation.st_ino)
                    and {entry.name for entry in destination.iterdir()} == {".git"}
                    and stat.S_ISREG((destination / ".git").lstat().st_mode)
                )
                if (
                    target.common_dir != self.repo.common_dir
                    or (self.repo.management_only and target.root != destination)
                    or (not unpublished and target.status(True)["files"])
                ):
                    raise GitError("Worktree changed during creation; preserving files")
                if registered["locked"]:
                    self.unlock(str(destination), receipt.get("lockReason"))
                self.remove(str(destination), force=unpublished)
            elif destination.exists():
                if reservation is None:
                    raise GitError("Worktree registration disappeared; preserving files")
                current = destination.lstat()
                if (current.st_dev, current.st_ino) != (reservation.st_dev, reservation.st_ino):
                    raise GitError("Worktree reservation changed; preserving files")
                destination.rmdir()  # Only an empty, still-owned reservation.
            if owned_branch and receipt["branch"]:
                branch = receipt["branch"]
                if any(item["branch"] == branch for item in self.list()):
                    raise GitError("Created branch is now used by another worktree")
                self.repo.run(["update-ref", "-d", f"refs/heads/{branch}", receipt["head"]])

    def unlock(self, path: str, expected_reason: str | None = None) -> None:
        destination = self.destination(path)
        with repository_locks.hold(self.repo.common_dir):
            item = self._registered(destination)
            if expected_reason is not None and item.get("lockReason") != expected_reason:
                raise GitError("Worktree ownership changed")
            self.repo.run(["worktree", "unlock", "--", str(destination)])

    def _registered(self, path: Path) -> dict[str, Any]:
        item = next((entry for entry in self.list() if Path(entry["path"]).resolve() == path), None)
        if item is None:
            raise GitError("Worktree is not registered with this repository")
        if item["bare"] or GitRepository(path).git_dir == self.repo.common_dir:
            raise GitError("The main repository cannot be removed as a worktree")
        return item

    def remove(self, path: str, force: bool = False, override_lock: bool = False) -> None:
        destination = self.destination(path)
        with repository_locks.hold(self.repo.common_dir):
            self._registered(destination)
            target = GitRepository(destination, management_only=self.repo.management_only)
            if target.common_dir != self.repo.common_dir:
                raise GitError("Worktree repository identity changed")
            if not force and target.status(include_ignored=True)["files"]:
                raise GitError("Worktree contains modified, untracked or ignored files")
            self.repo.run(
                [
                    "worktree",
                    "remove",
                    *(["--force"] * (2 if override_lock else 1) if force else []),
                    "--",
                    str(destination),
                ],
                timeout=60,
                **({"management_context": target} if self.repo.management_only else {}),
            )

    def create_workspace_tree(
        self, request: dict[str, Any], *, detached: bool = False
    ) -> dict[str, Any]:
        name = request["workspaceName"].strip()
        if not name:
            raise ValueError("Workspace name is required")
        branch = None if detached else valid_ref(request["branchName"].strip())
        with repository_locks.hold(self.repo.common_dir):
            remote = request.get("fetchRemote")
            if remote:
                remote = valid_ref(remote)
                remotes = self.repo.run(["remote"])[0].splitlines()
                if remote not in remotes:
                    raise ValueError("Unknown Git remote")
                from local_runtime.git.network import run_remote_git

                run_remote_git(
                    self.repo,
                    [
                        "fetch",
                        "--no-tags",
                        remote,
                        f"+refs/heads/{branch}:refs/remotes/{remote}/{branch}",
                    ],
                    remote,
                )
            code = 1
            if branch is not None:
                _, code = self.repo.run(
                    ["show-ref", "--verify", "--quiet", f"refs/heads/{branch}"], allowed=(0, 1)
                )
            exists = code == 0
            if exists and not request.get("allowExistingBranch"):
                raise GitError("Branch already exists")
            base = (
                f"refs/heads/{branch}"
                if exists
                else request.get("baseRef")
                or (f"refs/remotes/{remote}/{branch}" if remote else "HEAD")
            )
            base = valid_ref(base)
            commit = self.repo.run(["rev-parse", "--verify", f"{base}^{{commit}}"])[0].strip()
            location = request.get("location")
            if location is not None:
                path = self.destination(location.strip())
                if not path.parent.is_dir():
                    raise ValueError("Worktree location parent directory does not exist")
            else:
                path = self.managed_path(name)
                managed_root = managed_worktrees_root(self.home)
                managed_root.mkdir(parents=True, exist_ok=True)
                if path.parent.is_symlink():
                    raise ValueError("Managed worktree directories cannot contain symlinks")
                path.parent.mkdir(exist_ok=True)
                if not path.parent.resolve().is_relative_to(managed_root.resolve()):
                    raise ValueError("Managed worktree path escapes the managed directory")
            reason = f"cairnly-worktree-create:{uuid.uuid4()}"
            tree = self.create(
                str(path), branch, commit, existing_branch=exists, lock=True, lock_reason=reason
            )
            return {
                **tree,
                "workspaceName": name,
                "baseRef": commit,
                "gitCommonDir": str(self.repo.common_dir),
                "sourceWorkspaceRoot": str(self.repo.root),
                "creationId": reason,
                "createdBranch": branch is not None and not exists,
            }
