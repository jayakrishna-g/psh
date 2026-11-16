"""Typed GitLab CLI operations executed on the repository's Runtime host."""

from __future__ import annotations

import re
from typing import Any

from local_runtime.git.service import (
    GitError,
    GitRepository,
    repository_locks,
    run_program,
    safe_error,
    valid_ref,
)


class GitLab:
    def __init__(self, repo: GitRepository) -> None:
        self.repo = repo

    def status(self) -> dict[str, Any]:
        try:
            run_program(self.repo.root, ["glab", "--version"], timeout=5)
        except GitError as exc:
            return {"installed": False, "authenticated": False, "detail": str(exc)}
        try:
            run_program(self.repo.root, ["glab", "auth", "status"], timeout=8)
            return {
                "installed": True,
                "authenticated": True,
                "detail": "GitLab CLI is authenticated.",
            }
        except GitError as exc:
            return {"installed": True, "authenticated": False, "detail": str(exc)}

    def create(self, request: dict[str, Any]) -> dict[str, Any]:
        title = request["title"].strip()
        if not title:
            raise ValueError("Merge request title is required")
        args = ["glab", "mr", "create", "--title", title, "--yes"]
        if request.get("description"):
            args.extend(["--description", request["description"]])
        for key, flag in (("sourceBranch", "--source-branch"), ("targetBranch", "--target-branch")):
            if request.get(key):
                args.extend([flag, valid_ref(request[key])])
        if request.get("draft", True):
            args.append("--draft")
        with repository_locks.hold(self.repo.common_dir):
            output, _ = run_program(self.repo.root, args, timeout=60, merge_stderr=True)
        output = safe_error(output).strip()
        match = re.search(r"https?://[^\s]+", output)
        return {"output": output, **({"url": match[0].rstrip("),.")} if match else {})}
