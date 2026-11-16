import pytest
from local_runtime.git import gitlab
from local_runtime.git.service import safe_error


def test_cli_status_does_not_return_auth_output(repo, monkeypatch):
    monkeypatch.setattr(gitlab, "run_program", lambda *args, **kwargs: ("Token: confidential", 0))
    result = gitlab.GitLab(repo).status()
    assert result["authenticated"]
    assert "confidential" not in str(result)


def test_create_uses_bounded_cli_args_without_shell_interpolation(repo, monkeypatch):
    calls = []

    def run(root, args, **kwargs):
        calls.append((root, args, kwargs))
        return "Created https://git.example/group/repo/-/merge_requests/1\n", 0

    monkeypatch.setattr(gitlab, "run_program", run)
    body = {
        "title": "literal $(touch file)",
        "description": "line one\nline two",
        "sourceBranch": "feature",
        "draft": True,
    }
    result = gitlab.GitLab(repo).create(body)
    assert calls[0][0] == repo.root
    assert calls[0][1] == [
        "glab",
        "mr",
        "create",
        "--title",
        body["title"],
        "--yes",
        "--description",
        body["description"],
        "--source-branch",
        "feature",
        "--draft",
    ]
    assert calls[0][2]["timeout"] == 60
    assert result["url"].endswith("/1")
    with pytest.raises(ValueError):
        gitlab.GitLab(repo).create({"title": "Invalid", "sourceBranch": "--output=/tmp/file"})


def test_error_details_redact_gitlab_tokens_and_url_passwords():
    result = safe_error("failed for https://oauth2:secret@git.example/repo with glpat-secrettoken")
    assert "secret" not in result
