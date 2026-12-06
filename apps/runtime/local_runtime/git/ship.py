"""Runtime-owned commit/push/MR workflow under one repository lock."""

from __future__ import annotations

from typing import Any

from local_runtime.git.gitlab import GitLab
from local_runtime.git.service import GitError, GitRepository, repository_locks, safe_error


class GitShipError(GitError):
    def __init__(self, message: str, result: dict[str, Any]) -> None:
        super().__init__(message)
        self.result = result


class GitShip:
    def __init__(self, repo: GitRepository) -> None:
        self.repo = repo

    def run(self, request: dict[str, Any]) -> dict[str, Any]:
        action = request["action"]
        if action not in {"commit", "push", "commit_push", "create_mr", "commit_push_mr"}:
            raise ValueError("Unknown Git action")
        steps = [
            {"id": key, "label": label, "status": "pending"}
            for key, label in (
                ("validate", "Validating repository"),
                ("commit", "Committing changes"),
                ("push", "Pushing branch"),
                ("mr", "Creating merge request"),
            )
        ]
        result = {"action": action, "steps": steps, "pushed": False}

        def mark(key: str, status: str, detail: str | None = None) -> None:
            step = next(step for step in steps if step["id"] == key)
            step.update(status=status)
            if detail is not None:
                step["detail"] = detail

        with repository_locks.hold(self.repo.common_dir):
            try:
                mark("validate", "running")
                status = self.repo.status()
                requested = (request.get("push") or {}).get("branch")
                if action != "commit" and requested and requested != status["branch"]:
                    # The commit lands on HEAD; pushing another branch would publish
                    # a ref that does not contain it.
                    raise ValueError(
                        f"Push branch {requested!r} does not match the checked-out branch {status['branch']!r}"
                    )
                mark("validate", "success")
                if action in {"commit", "commit_push", "commit_push_mr"} and status["files"]:
                    mark("commit", "running")
                    files = request.get("files")
                    all_files = request.get("all")
                    sha = self.repo.commit(
                        request.get("commitMessage") or "Update from Cairnly Desktop",
                        files,
                        all_files if all_files is not None else not files,
                    )
                    result["commitSha"] = sha
                    mark("commit", "success", sha)
                else:
                    mark(
                        "commit",
                        "skipped",
                        "No working tree changes." if not status["files"] else None,
                    )
                if action != "commit":
                    mark("push", "running")
                    push = request.get("push") or {}
                    self.repo.push(
                        push.get("remote", "origin"),
                        push.get("branch"),
                        push.get("setUpstream", False),
                    )
                    result["pushed"] = True
                    mark("push", "success")
                else:
                    mark("push", "skipped")
                if action in {"create_mr", "commit_push_mr"}:
                    mark("mr", "running")
                    branch = self.repo.status()["branch"]
                    mr = request.get("mergeRequest") or {}
                    created = GitLab(self.repo).create(
                        {
                            **mr,
                            "title": mr.get("title")
                            or request.get("commitMessage")
                            or branch
                            or "Update",
                            "sourceBranch": mr.get("sourceBranch") or branch,
                            "draft": mr.get("draft", True),
                        }
                    )
                    if created.get("url"):
                        result["mergeRequestUrl"] = created["url"]
                    mark("mr", "success", created.get("url") or created["output"])
                else:
                    mark("mr", "skipped")
                return result
            except (GitError, OSError, ValueError) as exc:
                message = safe_error(str(exc))
                for step in steps:
                    if step["status"] == "running":
                        step.update(status="failed", detail=message)
                    elif step["status"] == "pending":
                        step.update(status="skipped")
                raise GitShipError(message, result) from exc
