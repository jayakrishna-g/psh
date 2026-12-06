from __future__ import annotations

import asyncio
import gzip
import hashlib
import io
import json
import os
import tarfile
from pathlib import Path

import httpx2
import pytest
import structlog
from fastapi import HTTPException
from local_runtime.schemas.skills import InstallSkillRequest
from local_runtime.settings import RuntimeSettings
from local_runtime.skills import reviewed_install
from local_runtime.skills.http_router import install_skill, list_installed_skill_revisions
from local_runtime.skills.reviewed_install import (
    read_lock,
    recover_skill_installs,
    skills_root_paths,
)
from pydantic_ai_skills.directory import _find_skill_files
from cairnly_sdk.skills import SkillFile, content_digest

SKILL_MD = b"---\nname: pdf\ndescription: Read PDFs\n---\n# PDF\n"
COMMIT = "a" * 40


def _settings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> RuntimeSettings:
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    return RuntimeSettings(
        dev_mode=True, db_path=tmp_path / "db.sqlite", lock_path=tmp_path / "runtime.lock", gitlab_pat="test-gitlab-pat"
    )


class _NoopRegistry:
    async def get(self, _workspace_id: str):
        return None


class _NoopStore:
    async def list(self):
        return []


def _repo_archive(entries: dict[str, bytes], *, executable: frozenset[str] = frozenset()) -> bytes:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        for name, content in entries.items():
            info = tarfile.TarInfo(f"skills-{'a' * 7}/{name}")
            info.size = len(content)
            info.mode = 0o755 if name in executable else 0o644
            tar.addfile(info, io.BytesIO(content))
    return out.getvalue()


def _status_error(status: int, code: str) -> httpx2.HTTPStatusError:
    request = httpx2.Request("POST", "http://gw/v1/store/skills/resolve-install")
    response = httpx2.Response(status, json={"detail": {"code": code, "message": "x"}}, request=request)
    return httpx2.HTTPStatusError("err", request=request, response=response)


class _Gateway:
    def __init__(self, descriptor: dict | None = None, error: Exception | None = None) -> None:
        self.descriptor = descriptor
        self.error = error
        self.requests: list[tuple[str, dict | None]] = []

    async def request_json(self, *, method: str, path: str, json_body=None):
        self.requests.append((path, json_body))
        if path == "/v1/store/skills/resolve-install":
            if self.error is not None:
                raise self.error
            return self.descriptor
        return {"ok": True}


def _descriptor(
    files: list[SkillFile],
    *,
    revision_id: str = "rev_1",
    skill_id: str = "anthropics-skills/pdf",
    install_name: str = "pdf",
    kind: str = "github_repo",
) -> dict:
    upstream = {
        "kind": kind,
        "host": "github.com" if kind == "github_repo" else "gitlab.com",
        "repo": "anthropics/skills" if kind == "github_repo" else "fm_deploy/aif_skills",
        "commit_sha": COMMIT,
        "source_path": f"skills/{install_name}",
        "content_digest": content_digest(files),
    }
    if kind == "github_repo":
        upstream["archive_url"] = f"https://codeload.github.com/anthropics/skills/tar.gz/{COMMIT}"
    else:
        upstream["project_id"] = "fm_deploy%2Faif_skills"
    return {
        "skill_id": skill_id,
        "install_name": install_name,
        "display_name": "PDF",
        "revision_id": revision_id,
        "install_type": "upstream_pinned",
        "upstream": upstream,
    }


class _Upstream:
    """Serves repository archives the way codeload and GitLab do, and records requests."""

    def __init__(self, archive: bytes, status: int = 200) -> None:
        self.archive, self.status = archive, status
        self.requests: list[httpx2.Request] = []

    def install(self, monkeypatch: pytest.MonkeyPatch) -> _Upstream:
        def handler(request: httpx2.Request) -> httpx2.Response:
            self.requests.append(request)
            return httpx2.Response(self.status, content=self.archive if self.status == 200 else b"", request=request)

        monkeypatch.setattr(
            reviewed_install,
            "make_http_client",
            lambda **kwargs: httpx2.AsyncClient(transport=httpx2.MockTransport(handler), **kwargs),
        )
        return self


PDF_FILES = [SkillFile("SKILL.md", SKILL_MD), SkillFile("scripts/run.py", b"print(1)\n", True)]
PDF_REPO = _repo_archive(
    {"README.md": b"root", "skills/pdf/SKILL.md": SKILL_MD, "skills/pdf/scripts/run.py": b"print(1)\n"},
    executable=frozenset({"skills/pdf/scripts/run.py"}),
)


async def _install(gateway, tmp_path: Path, monkeypatch, *, target: str = "global", skill_id: str = "anthropics-skills/pdf"):
    settings = _settings(tmp_path, monkeypatch)
    body = InstallSkillRequest(skill_id=skill_id, display_name="PDF", target=target)
    return await install_skill(body, gateway, settings, _NoopRegistry(), _NoopStore())


def _skills_root(tmp_path: Path) -> Path:
    return tmp_path / "data" / "skills"


async def test_installs_the_pinned_github_archive_and_records_the_lock(tmp_path, monkeypatch) -> None:
    upstream = _Upstream(PDF_REPO).install(monkeypatch)
    gateway = _Gateway(_descriptor(PDF_FILES))

    response = await _install(gateway, tmp_path, monkeypatch)

    root = _skills_root(tmp_path)
    assert response.ok and Path(response.installed_path) == root / "pdf"
    assert (root / "pdf" / "SKILL.md").read_bytes() == SKILL_MD
    assert os.access(root / "pdf" / "scripts" / "run.py", os.X_OK)
    assert not (root / "pdf" / "README.md").exists()
    entry = read_lock(root)["pdf"]
    assert (entry["revision_id"], entry["commit_sha"]) == ("rev_1", COMMIT)
    assert entry["content_digest"] == content_digest(PDF_FILES)
    assert gateway.requests[0][1] == {
        "skill_id": "anthropics-skills/pdf",
        "supported_install_types": ["upstream_pinned", "marketplace_archive"],
    }
    # Anonymous, at the approved commit.
    (request,) = upstream.requests
    assert str(request.url) == f"https://codeload.github.com/anthropics/skills/tar.gz/{COMMIT}"
    assert "private-token" not in request.headers and "authorization" not in request.headers
    assert (
        "/v1/store/downloads",
        {"resource_type": "skill", "resource_id": "anthropics-skills/pdf", "source": "marketplace"},
    ) in gateway.requests
    # Nothing but the real skill is discoverable under the skills root.
    assert [p.relative_to(root).as_posix() for p in _find_skill_files(root, 3)] == ["pdf/SKILL.md"]


async def test_gitlab_installs_send_the_token_only_to_the_configured_gitlab(tmp_path, monkeypatch) -> None:
    upstream = _Upstream(PDF_REPO).install(monkeypatch)

    await _install(_Gateway(_descriptor(PDF_FILES, kind="gitlab_project")), tmp_path, monkeypatch)

    (request,) = upstream.requests
    assert request.url.host == "gitlab.com"
    # The project path stays encoded on the wire, as GitLab's API needs.
    assert request.url.raw_path.startswith(b"/api/v4/projects/fm_deploy%2Faif_skills/repository/archive.tar.gz?")
    assert (request.url.params["sha"], request.url.params["path"]) == (COMMIT, "skills/pdf")
    assert request.headers["private-token"] == "test-gitlab-pat"

    other = _descriptor(PDF_FILES, kind="gitlab_project")
    other["upstream"]["host"] = "gitlab.example.com"
    with pytest.raises(HTTPException) as exc:
        await _install(_Gateway(other), tmp_path, monkeypatch)
    assert exc.value.detail["code"] == "invalid_descriptor"
    assert len(upstream.requests) == 1


async def test_refuses_files_that_differ_from_the_approved_digest(tmp_path, monkeypatch) -> None:
    _Upstream(_repo_archive({"skills/pdf/SKILL.md": SKILL_MD + b"tampered"})).install(monkeypatch)

    with pytest.raises(HTTPException) as exc:
        await _install(_Gateway(_descriptor(PDF_FILES)), tmp_path, monkeypatch)

    assert exc.value.status_code == 409 and exc.value.detail["code"] == "content_mismatch"
    assert not (_skills_root(tmp_path) / "pdf").exists()


@pytest.mark.parametrize(
    "change",
    [
        {"archive_url": "https://evil.example.com/x.tar.gz"},
        {"archive_url": f"https://codeload.github.com/other/repo/tar.gz/{COMMIT}"},
        {"commit_sha": "main"},
        {"content_digest": ""},
        {"kind": "svn"},
    ],
)
async def test_only_pinned_allowlisted_locations_are_downloaded(tmp_path, monkeypatch, change) -> None:
    upstream = _Upstream(PDF_REPO).install(monkeypatch)
    descriptor = _descriptor(PDF_FILES)
    descriptor["upstream"].update(change)

    with pytest.raises(HTTPException) as exc:
        await _install(_Gateway(descriptor), tmp_path, monkeypatch)

    assert exc.value.detail["code"] == "invalid_descriptor"
    assert upstream.requests == []


@pytest.mark.parametrize(
    ("status", "code", "expected_status", "expected_code"),
    [
        (404, "skill_not_available", 404, "skill_not_available"),
        (426, "client_upgrade_required", 426, "client_upgrade_required"),
        (503, "whatever", 503, "marketplace_unavailable"),
    ],
)
async def test_marketplace_errors_become_clear_codes(
    tmp_path, monkeypatch, status, code, expected_status, expected_code
) -> None:
    gateway = _Gateway(error=_status_error(status, code))

    with pytest.raises(HTTPException) as exc:
        await _install(gateway, tmp_path, monkeypatch)

    assert exc.value.status_code == expected_status
    assert exc.value.detail["code"] == expected_code
    if expected_code == "skill_not_available":
        assert exc.value.detail["message"] == "PDF isn't available in the Marketplace."


@pytest.mark.parametrize(
    ("status", "expected_status", "expected_code"),
    [(404, 410, "upstream_gone"), (403, 403, "upstream_unauthorized"), (502, 503, "upstream_unreachable")],
)
async def test_upstream_failures_are_reported_distinctly(
    tmp_path, monkeypatch, status, expected_status, expected_code
) -> None:
    _Upstream(b"", status=status).install(monkeypatch)

    with pytest.raises(HTTPException) as exc:
        await _install(_Gateway(_descriptor(PDF_FILES)), tmp_path, monkeypatch)

    assert exc.value.status_code == expected_status and exc.value.detail["code"] == expected_code


async def test_refuses_a_folder_owned_by_another_skill(tmp_path, monkeypatch) -> None:
    root = _skills_root(tmp_path)
    (root / "pdf").mkdir(parents=True)
    (root / "pdf" / "SKILL.md").write_bytes(b"---\nname: pdf\ndescription: mine\n---\n")
    reviewed_install._write_lock(root, {"pdf": {"skill_id": "someone-else/pdf", "revision_id": "r"}})
    upstream = _Upstream(PDF_REPO).install(monkeypatch)

    with pytest.raises(HTTPException) as exc:
        await _install(_Gateway(_descriptor(PDF_FILES)), tmp_path, monkeypatch)

    assert exc.value.status_code == 409 and exc.value.detail["code"] == "skill_name_taken"
    assert b"mine" in (root / "pdf" / "SKILL.md").read_bytes()
    assert upstream.requests == []  # refused before downloading


async def test_an_unowned_copy_points_to_use_approved_version(tmp_path, monkeypatch) -> None:
    root = _skills_root(tmp_path)
    (root / "pdf").mkdir(parents=True)
    (root / "pdf" / "SKILL.md").write_bytes(b"---\nname: pdf\ndescription: installed before review\n---\n")
    upstream = _Upstream(PDF_REPO).install(monkeypatch)

    with pytest.raises(HTTPException) as exc:
        await _install(_Gateway(_descriptor(PDF_FILES)), tmp_path, monkeypatch)

    assert exc.value.status_code == 409 and exc.value.detail["code"] == "unowned_copy_present"
    assert "Use approved version" in exc.value.detail["message"]
    assert b"before review" in (root / "pdf" / "SKILL.md").read_bytes()
    assert upstream.requests == []


async def test_a_confirmed_replace_takes_over_a_folder_no_skill_owns(tmp_path, monkeypatch) -> None:
    settings = _settings(tmp_path, monkeypatch)
    _Upstream(PDF_REPO).install(monkeypatch)
    root = _skills_root(tmp_path)
    (root / "pdf").mkdir(parents=True)
    (root / "pdf" / "SKILL.md").write_bytes(b"---\nname: pdf\ndescription: installed before review\n---\n")
    body = InstallSkillRequest(skill_id="anthropics-skills/pdf", display_name="PDF", target="global", replace_unowned=True)

    await install_skill(body, _Gateway(_descriptor(PDF_FILES)), settings, _NoopRegistry(), _NoopStore())

    assert (root / "pdf" / "SKILL.md").read_bytes() == SKILL_MD
    assert read_lock(root)["pdf"]["revision_id"] == "rev_1"

    # A folder the lock gives to another skill is never replaced, even when asked.
    reviewed_install._write_lock(root, {"pdf": {"skill_id": "someone-else/pdf", "revision_id": "r"}})
    with pytest.raises(HTTPException) as exc:
        await install_skill(body, _Gateway(_descriptor(PDF_FILES)), settings, _NoopRegistry(), _NoopStore())
    assert exc.value.detail["code"] == "skill_name_taken"


async def test_update_replaces_files_and_failed_swap_keeps_old_version(tmp_path, monkeypatch) -> None:
    root = _skills_root(tmp_path)
    old_files = [SkillFile("SKILL.md", SKILL_MD), SkillFile("old.md", b"old")]
    _Upstream(_repo_archive({"skills/pdf/SKILL.md": SKILL_MD, "skills/pdf/old.md": b"old"})).install(monkeypatch)
    await _install(_Gateway(_descriptor(old_files)), tmp_path, monkeypatch)

    v2 = [SkillFile("SKILL.md", SKILL_MD + b"v2")]
    _Upstream(_repo_archive({"skills/pdf/SKILL.md": SKILL_MD + b"v2"})).install(monkeypatch)
    await _install(_Gateway(_descriptor(v2, revision_id="rev_2")), tmp_path, monkeypatch)
    assert not (root / "pdf" / "old.md").exists()
    assert read_lock(root)["pdf"]["revision_id"] == "rev_2"

    real_replace = os.replace

    def failing_replace(src, dst):
        if ".new-" in str(src):
            raise OSError("disk full")
        return real_replace(src, dst)

    monkeypatch.setattr(reviewed_install.os, "replace", failing_replace)
    v3 = [SkillFile("SKILL.md", SKILL_MD + b"v3")]
    _Upstream(_repo_archive({"skills/pdf/SKILL.md": SKILL_MD + b"v3"})).install(monkeypatch)
    with pytest.raises(HTTPException) as exc:
        await _install(_Gateway(_descriptor(v3, revision_id="rev_3")), tmp_path, monkeypatch)
    assert exc.value.detail["code"] == "install_failed"
    assert (root / "pdf" / "SKILL.md").read_bytes() == SKILL_MD + b"v2"
    assert read_lock(root)["pdf"]["revision_id"] == "rev_2"


def test_recovery_restores_interrupted_update_and_clears_staging(tmp_path) -> None:
    root = tmp_path / "skills"
    root.mkdir()
    staging, _ = skills_root_paths(root)
    old, new = staging / f"pdf.old-{'a' * 32}", staging / f"xlsx.new-{'b' * 32}"
    old.mkdir(parents=True)
    (old / "SKILL.md").write_bytes(SKILL_MD)
    new.mkdir()
    (staging / "notes").mkdir()

    recover_skill_installs(root)

    assert (root / "pdf" / "SKILL.md").read_bytes() == SKILL_MD
    # Only what an install left behind is touched.
    assert [p.name for p in staging.iterdir()] == ["notes"]


def test_recovery_never_follows_a_symlinked_staging_dir(tmp_path) -> None:
    root = tmp_path / "ws" / ".cairnly" / "skills"
    root.mkdir(parents=True)
    outside = tmp_path / "home"
    (outside / f"docs.new-{'c' * 32}").mkdir(parents=True)
    (outside / "projects").mkdir()
    staging, _ = skills_root_paths(root)
    staging.symlink_to(outside, target_is_directory=True)

    recover_skill_installs(root)

    assert not staging.exists() and not staging.is_symlink()
    assert sorted(p.name for p in outside.iterdir()) == [f"docs.new-{'c' * 32}", "projects"]


async def test_a_failed_lock_write_after_the_swap_keeps_the_skill_owned(tmp_path, monkeypatch) -> None:
    root = _skills_root(tmp_path)
    _Upstream(PDF_REPO).install(monkeypatch)
    real_write = reviewed_install._write_lock
    calls = {"n": 0}

    def flaky_write(skills_root, skills):
        calls["n"] += 1
        if calls["n"] == 2:  # the write that records the new revision
            raise OSError("disk full")
        return real_write(skills_root, skills)

    monkeypatch.setattr(reviewed_install, "_write_lock", flaky_write)
    await _install(_Gateway(_descriptor(PDF_FILES)), tmp_path, monkeypatch)
    assert read_lock(root)["pdf"]["skill_id"] == "anthropics-skills/pdf"
    assert "revision_id" not in read_lock(root)["pdf"]

    # A retry of the same skill isn't refused as someone else's folder.
    monkeypatch.setattr(reviewed_install, "_write_lock", real_write)
    await _install(_Gateway(_descriptor(PDF_FILES)), tmp_path, monkeypatch)
    assert read_lock(root)["pdf"]["revision_id"] == "rev_1"


def test_installed_entries_skip_folders_deleted_by_hand(tmp_path) -> None:
    root = tmp_path / "skills"
    (root / "pdf").mkdir(parents=True)
    (root / "pdf" / "SKILL.md").write_bytes(SKILL_MD)
    reviewed_install._write_lock(
        root, {"pdf": {"skill_id": "a/pdf", "revision_id": "r1"}, "gone": {"skill_id": "a/gone", "revision_id": "r1"}}
    )

    assert list(reviewed_install.installed_entries(root)) == ["pdf"]


async def test_installed_revisions_lists_global_and_workspace_without_changing_anything(tmp_path, monkeypatch) -> None:
    _settings(tmp_path, monkeypatch)
    global_root = _skills_root(tmp_path)
    (global_root / "pdf").mkdir(parents=True)
    (global_root / "pdf" / "SKILL.md").write_bytes(SKILL_MD)
    reviewed_install._write_lock(global_root, {"pdf": {"skill_id": "a/pdf", "revision_id": "r1"}})
    workspace = tmp_path / "ws"
    ws_root = workspace / ".cairnly" / "skills"
    (ws_root / "xlsx").mkdir(parents=True)
    (ws_root / "xlsx" / "SKILL.md").write_bytes(b"---\nname: xlsx\ndescription: s\n---\n")
    staging, _ = skills_root_paths(ws_root)
    leftover = staging / f"docs.new-{'d' * 32}"
    leftover.mkdir(parents=True)
    reviewed_install._write_lock(ws_root, {"xlsx": {"skill_id": "a/xlsx", "revision_id": "r2"}})

    result = await list_installed_skill_revisions(workspace_root=str(workspace))

    assert result["global"] == {"pdf": {"skill_id": "a/pdf", "revision_id": "r1"}}
    assert result["workspace"] == {"xlsx": {"skill_id": "a/xlsx", "revision_id": "r2"}}
    assert leftover.is_dir()  # a read never touches the folder


async def test_legacy_installs_never_write_into_a_reviewed_skill_folder(tmp_path, monkeypatch) -> None:
    settings = _settings(tmp_path, monkeypatch)
    root = _skills_root(tmp_path)
    (root / "pdf").mkdir(parents=True)
    (root / "pdf" / "SKILL.md").write_bytes(SKILL_MD)
    reviewed_install._write_lock(root, {"pdf": {"skill_id": "anthropics-skills/pdf", "revision_id": "rev_1"}})
    body = InstallSkillRequest(source="community", item_id="someone/repo/pdf", display_name="pdf", target="global")

    with pytest.raises(HTTPException) as exc:
        await install_skill(body, _Gateway(), settings, _NoopRegistry(), _NoopStore())

    assert exc.value.status_code == 409 and exc.value.detail["code"] == "skill_name_taken"


async def test_refuses_a_workspace_whose_skills_folder_is_a_link(tmp_path, monkeypatch) -> None:
    settings = _settings(tmp_path, monkeypatch)
    upstream = _Upstream(PDF_REPO).install(monkeypatch)
    workspace, outside = tmp_path / "ws", tmp_path / "elsewhere"
    (workspace / ".cairnly").mkdir(parents=True)
    outside.mkdir()
    (workspace / ".cairnly" / "skills").symlink_to(outside, target_is_directory=True)
    body = InstallSkillRequest(
        skill_id="anthropics-skills/pdf", display_name="PDF", target="workspace", workspace_root=str(workspace)
    )

    with pytest.raises(HTTPException) as exc:
        await install_skill(body, _Gateway(_descriptor(PDF_FILES)), settings, _NoopRegistry(), _NoopStore())

    assert exc.value.detail["code"] == "workspace_skills_link"
    assert list(outside.iterdir()) == [] and upstream.requests == []


async def test_an_unreadable_lock_file_stops_installs_without_being_overwritten(tmp_path, monkeypatch) -> None:
    _Upstream(PDF_REPO).install(monkeypatch)
    root = _skills_root(tmp_path)
    root.mkdir(parents=True)
    _, lock_path = skills_root_paths(root)
    lock_path.write_text("<<<<<<< merge conflict", encoding="utf-8")

    with pytest.raises(HTTPException) as exc:
        await _install(_Gateway(_descriptor(PDF_FILES)), tmp_path, monkeypatch)

    assert exc.value.status_code == 409 and exc.value.detail["code"] == "lock_file_unreadable"
    assert lock_path.read_text(encoding="utf-8") == "<<<<<<< merge conflict"
    assert read_lock(root) == {}  # display still works


async def test_malformed_lock_entries_are_ignored(tmp_path, monkeypatch) -> None:
    _Upstream(PDF_REPO).install(monkeypatch)
    root = _skills_root(tmp_path)
    reviewed_install._write_lock(root, {"pdf": "x", "xlsx": {"revision_id": "r"}})

    await _install(_Gateway(_descriptor(PDF_FILES)), tmp_path, monkeypatch)

    assert read_lock(root)["pdf"]["revision_id"] == "rev_1"


@pytest.mark.parametrize("change", [{"skill_id": "someone-else/pdf"}, {"revision_id": ""}])
async def test_a_descriptor_for_another_skill_or_without_a_revision_is_refused(tmp_path, monkeypatch, change) -> None:
    upstream = _Upstream(PDF_REPO).install(monkeypatch)

    with pytest.raises(HTTPException) as exc:
        await _install(_Gateway(dict(_descriptor(PDF_FILES), **change)), tmp_path, monkeypatch)

    assert exc.value.detail["code"] == "invalid_descriptor" and upstream.requests == []


async def test_a_non_json_marketplace_answer_reads_as_unavailable(tmp_path, monkeypatch) -> None:
    gateway = _Gateway(error=ValueError("Expecting value"))

    with pytest.raises(HTTPException) as exc:
        await _install(gateway, tmp_path, monkeypatch)

    assert exc.value.status_code == 503 and exc.value.detail["code"] == "marketplace_unavailable"


async def test_any_swap_failure_keeps_the_previous_version(tmp_path, monkeypatch) -> None:
    _Upstream(PDF_REPO).install(monkeypatch)
    await _install(_Gateway(_descriptor(PDF_FILES)), tmp_path, monkeypatch)

    def broken_extract(files, destination):
        raise ValueError("unexpected")

    monkeypatch.setattr(reviewed_install, "extract_to_directory", broken_extract)
    with pytest.raises(HTTPException) as exc:
        await _install(_Gateway(_descriptor(PDF_FILES, revision_id="rev_2")), tmp_path, monkeypatch)

    assert exc.value.detail["code"] == "install_failed"
    assert read_lock(_skills_root(tmp_path))["pdf"]["revision_id"] == "rev_1"
    assert (_skills_root(tmp_path) / "pdf" / "SKILL.md").read_bytes() == SKILL_MD


async def test_concurrent_installs_of_the_same_skill_are_serialized(tmp_path, monkeypatch) -> None:
    _Upstream(PDF_REPO).install(monkeypatch)

    results = await asyncio.gather(
        _install(_Gateway(_descriptor(PDF_FILES)), tmp_path, monkeypatch),
        _install(_Gateway(_descriptor(PDF_FILES)), tmp_path, monkeypatch),
    )

    assert all(r.ok for r in results)
    lock = json.loads((_skills_root(tmp_path).parent / "skills.lock.json").read_text())
    assert lock["skills"]["pdf"]["revision_id"] == "rev_1"


async def test_legacy_request_needs_source_and_item_id(tmp_path, monkeypatch) -> None:
    settings = _settings(tmp_path, monkeypatch)
    body = InstallSkillRequest(display_name="pdf", target="global")

    with pytest.raises(HTTPException) as exc:
        await install_skill(body, _Gateway(), settings, _NoopRegistry(), _NoopStore())
    assert exc.value.status_code == 422


async def test_concurrent_installs_of_different_skills_keep_both_lock_entries(tmp_path, monkeypatch) -> None:
    xlsx_md = b"---\nname: xlsx\ndescription: Sheets\n---\n"
    _Upstream(_repo_archive({"skills/pdf/SKILL.md": SKILL_MD, "skills/xlsx/SKILL.md": xlsx_md})).install(monkeypatch)
    pdf = _descriptor([SkillFile("SKILL.md", SKILL_MD)])
    xlsx = _descriptor([SkillFile("SKILL.md", xlsx_md)], skill_id="anthropics-skills/xlsx", install_name="xlsx")

    await asyncio.gather(
        _install(_Gateway(pdf), tmp_path, monkeypatch),
        _install(_Gateway(xlsx), tmp_path, monkeypatch, skill_id="anthropics-skills/xlsx"),
    )

    root = _skills_root(tmp_path)
    assert set(read_lock(root)) == {"pdf", "xlsx"}
    assert (root / "pdf" / "SKILL.md").read_bytes() == SKILL_MD
    assert (root / "xlsx" / "SKILL.md").read_bytes() == xlsx_md


@pytest.mark.parametrize("install_name", ["..", "a\\b", "Con", "a/b", ".hidden", "x" * 65])
async def test_rejects_install_names_outside_the_skill_name_rule(tmp_path, monkeypatch, install_name) -> None:
    descriptor = dict(_descriptor(PDF_FILES), install_name=install_name)

    with pytest.raises(HTTPException) as exc:
        await _install(_Gateway(descriptor), tmp_path, monkeypatch)

    assert exc.value.detail["code"] == "invalid_descriptor"


def test_error_code_is_read_from_the_cairnly_service_envelope() -> None:
    request = httpx2.Request("POST", "http://gw/x")
    envelope = {
        "error": {
            "code": "HTTPException",
            "message": "This skill isn't available in the Marketplace.",
            "details": {"code": "client_upgrade_required", "message": "Update Cairnly to install skills."},
        }
    }
    # A 400 with the envelope code still maps by code, not only by status.
    response = httpx2.Response(400, json=envelope, request=request)

    exc = reviewed_install.marketplace_install_error(response, "PDF")

    assert exc.status_code == 426 and exc.detail["code"] == "client_upgrade_required"


def test_an_unexpected_client_error_says_the_marketplace_refused_and_is_logged() -> None:
    request = httpx2.Request("POST", "http://gw/x")
    # e.g. a Marketplace without the skill_id install contract answers 422.
    response = httpx2.Response(422, json={"detail": [{"loc": ["body", "item_id"]}]}, request=request)

    with structlog.testing.capture_logs() as logs:
        exc = reviewed_install.marketplace_install_error(response, "PDF")

    assert exc.status_code == 502 and exc.detail["code"] == "marketplace_rejected_install"
    assert "PDF" in exc.detail["message"] and "422" in exc.detail["message"]
    assert logs[0]["event"] == "marketplace_install_unexpected_status"
    assert logs[0]["status_code"] == 422 and "item_id" in logs[0]["body"]


@pytest.mark.parametrize("status_code", [408, 409, 429, 500, 502])
def test_errors_that_clear_up_still_read_as_unavailable(status_code: int) -> None:
    request = httpx2.Request("POST", "http://gw/x")

    exc = reviewed_install.marketplace_install_error(httpx2.Response(status_code, request=request), "PDF")

    assert exc.status_code == 503 and exc.detail["code"] == "marketplace_unavailable"


async def test_installing_the_same_version_again_leaves_one_copy(tmp_path, monkeypatch) -> None:
    # Phase 3 validation step 3: a second click on Install must not duplicate.
    _Upstream(PDF_REPO).install(monkeypatch)
    gateway = _Gateway(_descriptor(PDF_FILES))

    first = await _install(gateway, tmp_path, monkeypatch)
    second = await _install(gateway, tmp_path, monkeypatch)

    root = _skills_root(tmp_path)
    assert first.ok and second.ok and second.installed_path == first.installed_path
    assert [p.relative_to(root).as_posix() for p in _find_skill_files(root, 3)] == ["pdf/SKILL.md"]
    assert list(read_lock(root)) == ["pdf"] and read_lock(root)["pdf"]["revision_id"] == "rev_1"
    assert (root / "pdf" / "SKILL.md").read_bytes() == SKILL_MD


async def test_global_and_project_installs_of_one_skill_live_side_by_side(tmp_path, monkeypatch) -> None:
    # Phase 3 validation step 3: one copy in Global and one in a project.
    settings = _settings(tmp_path, monkeypatch)
    _Upstream(PDF_REPO).install(monkeypatch)
    workspace = tmp_path / "ws"
    workspace.mkdir()

    await _install(_Gateway(_descriptor(PDF_FILES)), tmp_path, monkeypatch)
    body = InstallSkillRequest(
        skill_id="anthropics-skills/pdf", display_name="PDF", target="workspace", workspace_root=str(workspace)
    )
    await install_skill(body, _Gateway(_descriptor(PDF_FILES)), settings, _NoopRegistry(), _NoopStore())

    global_root, ws_root = _skills_root(tmp_path), workspace / ".cairnly" / "skills"
    assert (global_root / "pdf" / "SKILL.md").read_bytes() == SKILL_MD
    assert (ws_root / "pdf" / "SKILL.md").read_bytes() == SKILL_MD
    result = await list_installed_skill_revisions(workspace_root=str(workspace))
    assert result["global"]["pdf"]["revision_id"] == result["workspace"]["pdf"]["revision_id"] == "rev_1"


# --- Our copy (marketplace_archive) ---------------------------------------


def _copy_archive(files: list[SkillFile]) -> bytes:
    """Our copy's format: the skill folder's files only, sorted, no wrapper
    folder, mtime/uid/gid 0, 0755/0644, gzip without mtime or file name.
    (Once the SDK ships pack_skill_archive, this can call it instead.)"""
    tar_bytes = io.BytesIO()
    with tarfile.open(fileobj=tar_bytes, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for item in sorted(files, key=lambda f: f.path.encode("utf-8")):
            info = tarfile.TarInfo(item.path)
            info.size, info.mtime, info.uid, info.gid, info.uname, info.gname = len(item.data), 0, 0, 0, "", ""
            info.mode = 0o755 if item.executable else 0o644
            tar.addfile(info, io.BytesIO(item.data))
    out = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=out, mtime=0) as gz:
        gz.write(tar_bytes.getvalue())
    return out.getvalue()


PDF_COPY = _copy_archive(PDF_FILES)


def _copy_descriptor(files: list[SkillFile], data: bytes, *, revision_id: str = "rev_1", **archive) -> dict:
    return {
        "skill_id": "anthropics-skills/pdf",
        "install_name": "pdf",
        "display_name": "PDF",
        "revision_id": revision_id,
        "install_type": "marketplace_archive",
        "archive": {
            "path": f"/v1/store/skill-revisions/{revision_id}/archive",
            "sha256": hashlib.sha256(data).hexdigest(),
            "size": len(data),
            "content_digest": content_digest(files),
            **archive,
        },
    }


class _CopyGateway(_Gateway):
    """Also serves our copy through the gateway, the way request_bytes does."""

    def __init__(self, descriptor: dict, archive: bytes = b"", archive_error: Exception | None = None) -> None:
        super().__init__(descriptor)
        self.archive, self.archive_error = archive, archive_error
        self.downloads: list[tuple[str, int]] = []

    async def request_bytes(self, *, path: str, max_bytes: int):
        self.downloads.append((path, max_bytes))
        if self.archive_error is not None:
            raise self.archive_error
        return self.archive


async def test_installs_our_copy_through_the_gateway(tmp_path, monkeypatch) -> None:
    upstream = _Upstream(PDF_REPO).install(monkeypatch)
    gateway = _CopyGateway(_copy_descriptor(PDF_FILES, PDF_COPY), PDF_COPY)

    response = await _install(gateway, tmp_path, monkeypatch)

    root = _skills_root(tmp_path)
    assert Path(response.installed_path) == root / "pdf"
    assert (root / "pdf" / "SKILL.md").read_bytes() == SKILL_MD
    assert os.access(root / "pdf" / "scripts" / "run.py", os.X_OK)
    assert gateway.downloads == [("/v1/store/skill-revisions/rev_1/archive", len(PDF_COPY))]
    assert upstream.requests == []  # nothing from GitHub or GitLab
    entry = read_lock(root)["pdf"]
    assert (entry["revision_id"], entry["commit_sha"]) == ("rev_1", None)
    assert entry["content_digest"] == content_digest(PDF_FILES)
    assert [p.relative_to(root).as_posix() for p in _find_skill_files(root, 3)] == ["pdf/SKILL.md"]


@pytest.mark.parametrize(
    "served",
    [
        _copy_archive([SkillFile("SKILL.md", SKILL_MD + b"tampered")]),  # different bytes: sha256 differs
        PDF_COPY[:-1],  # truncated
    ],
)
async def test_our_copy_must_match_the_approved_hash(tmp_path, monkeypatch, served) -> None:
    gateway = _CopyGateway(_copy_descriptor(PDF_FILES, PDF_COPY), served)

    with pytest.raises(HTTPException) as exc:
        await _install(gateway, tmp_path, monkeypatch)

    assert exc.value.status_code == 409 and exc.value.detail["code"] == "content_mismatch"
    assert not (_skills_root(tmp_path) / "pdf").exists()


async def test_our_copy_must_hash_to_the_approved_content_digest(tmp_path, monkeypatch) -> None:
    other = _copy_archive([SkillFile("SKILL.md", SKILL_MD + b"other")])
    # The archive hash matches, but its files aren't the approved ones.
    descriptor = _copy_descriptor(PDF_FILES, other)

    with pytest.raises(HTTPException) as exc:
        await _install(_CopyGateway(descriptor, other), tmp_path, monkeypatch)

    assert exc.value.detail["code"] == "content_mismatch"
    assert not (_skills_root(tmp_path) / "pdf").exists()


def _gateway_error(code: str, status_code: int = 503) -> Exception:
    return reviewed_install.GatewayProxyError(status_code=status_code, code=code, message="x", method="GET", url="u")


def _archive_status(status: int) -> httpx2.HTTPStatusError:
    request = httpx2.Request("GET", "http://gw/v1/store/skill-revisions/rev_1/archive")
    response = httpx2.Response(status, json={"detail": {"code": "skill_not_available"}}, request=request)
    return httpx2.HTTPStatusError("err", request=request, response=response)


@pytest.mark.parametrize(
    ("error", "status_code", "code"),
    [
        (_archive_status(404), 404, "skill_not_available"),
        (_gateway_error("gateway_unreachable"), 503, "marketplace_unavailable"),
        (_gateway_error("response_too_large", 502), 409, "content_mismatch"),
    ],
)
async def test_our_copy_download_errors_are_clear(tmp_path, monkeypatch, error, status_code, code) -> None:
    gateway = _CopyGateway(_copy_descriptor(PDF_FILES, PDF_COPY), archive_error=error)

    with pytest.raises(HTTPException) as exc:
        await _install(gateway, tmp_path, monkeypatch)

    assert (exc.value.status_code, exc.value.detail["code"]) == (status_code, code)


async def test_an_expired_session_while_downloading_our_copy_is_raised_as_is(tmp_path, monkeypatch) -> None:
    gateway = _CopyGateway(_copy_descriptor(PDF_FILES, PDF_COPY), archive_error=_gateway_error("session_expired", 401))

    with pytest.raises(reviewed_install.GatewayProxyError):
        await _install(gateway, tmp_path, monkeypatch)


@pytest.mark.parametrize(
    "change",
    [
        {"path": "/v1/store/skill-revisions/rev_other/archive"},
        {"path": "https://elsewhere.example/archive.tar.gz"},
        {"sha256": "abc"},
        {"content_digest": "md5:x"},
        {"size": 0},
        {"size": reviewed_install.MAX_ARCHIVE_BYTES + 1},
        {"size": "12"},
    ],
)
async def test_an_invalid_copy_reference_is_refused_before_downloading(tmp_path, monkeypatch, change) -> None:
    gateway = _CopyGateway(_copy_descriptor(PDF_FILES, PDF_COPY, **change), PDF_COPY)

    with pytest.raises(HTTPException) as exc:
        await _install(gateway, tmp_path, monkeypatch)

    assert exc.value.detail["code"] == "invalid_descriptor" and gateway.downloads == []


async def test_our_copy_with_a_symlink_is_refused(tmp_path, monkeypatch) -> None:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        info = tarfile.TarInfo("SKILL.md")
        info.size = len(SKILL_MD)
        tar.addfile(info, io.BytesIO(SKILL_MD))
        link = tarfile.TarInfo("escape")
        link.type, link.linkname = tarfile.SYMTYPE, "/etc/passwd"
        tar.addfile(link)
    data = out.getvalue()

    with pytest.raises(HTTPException) as exc:
        await _install(_CopyGateway(_copy_descriptor(PDF_FILES, data), data), tmp_path, monkeypatch)

    assert exc.value.detail["code"] == "invalid_skill_archive"
    assert not (_skills_root(tmp_path) / "pdf").exists()



def _busy_replace(monkeypatch: pytest.MonkeyPatch, failures: int) -> list[tuple[str, str]]:
    """os.replace that fails like Windows does while a file is open, ``failures`` times."""
    from local_runtime.persistence.files import atomic

    calls: list[tuple[str, str]] = []
    real_replace = os.replace

    def replace(src, dst):
        calls.append((str(src), str(dst)))
        if len(calls) <= failures:
            raise PermissionError(32, "The process cannot access the file because it is being used by another process")
        return real_replace(src, dst)

    monkeypatch.setattr(os, "replace", replace)
    monkeypatch.setattr(atomic.time, "sleep", lambda _seconds: None)
    return calls


def test_a_swap_is_retried_while_a_file_is_briefly_in_use(tmp_path, monkeypatch) -> None:
    root = tmp_path / "skills"
    (root / "pdf").mkdir(parents=True)
    (root / "pdf" / "SKILL.md").write_bytes(b"old")
    staged = reviewed_install.new_staged_folder(root, "pdf")
    (staged / "SKILL.md").write_bytes(b"new")
    calls = _busy_replace(monkeypatch, failures=2)  # e.g. Defender scanning the new files

    reviewed_install.swap_staged_into_place(staged, root, "pdf")

    assert (root / "pdf" / "SKILL.md").read_bytes() == b"new"
    assert len(calls) == 4  # two refused, then aside + in
    # Short staged names keep paths under Windows' MAX_PATH.
    assert len(staged.name) == len("pdf.new-") + 8


def test_a_swap_gives_up_after_a_while_and_keeps_the_previous_version(tmp_path, monkeypatch) -> None:
    from local_runtime.persistence.files import atomic

    root = tmp_path / "skills"
    (root / "pdf").mkdir(parents=True)
    (root / "pdf" / "SKILL.md").write_bytes(b"old")
    staged = reviewed_install.new_staged_folder(root, "pdf")
    (staged / "SKILL.md").write_bytes(b"new")
    real_replace = os.replace
    refused: list[str] = []

    def replace(src, dst):
        # Moving the old folder aside works; the new folder stays locked.
        if ".new-" in str(src):
            refused.append(str(src))
            raise PermissionError(5, "Access is denied")
        return real_replace(src, dst)

    monkeypatch.setattr(os, "replace", replace)
    monkeypatch.setattr(atomic.time, "sleep", lambda _seconds: None)

    with pytest.raises(PermissionError):
        reviewed_install.swap_staged_into_place(staged, root, "pdf")
    assert len(refused) == reviewed_install._REPLACE_ATTEMPTS
    assert (root / "pdf" / "SKILL.md").read_bytes() == b"old"


def test_a_failed_lock_write_leaves_no_temporary_file(tmp_path, monkeypatch) -> None:
    root = tmp_path / "skills"
    _busy_replace(monkeypatch, failures=reviewed_install._REPLACE_ATTEMPTS)

    with pytest.raises(PermissionError):
        reviewed_install._write_lock(root, {"pdf": {"skill_id": "a/pdf"}})
    assert [p.name for p in root.parent.iterdir() if p.name.endswith(".tmp")] == []


def test_the_lock_file_write_is_retried(tmp_path, monkeypatch) -> None:
    root = tmp_path / "skills"
    _busy_replace(monkeypatch, failures=3)  # the Store reading skills.lock.json at that moment

    reviewed_install._write_lock(root, {"pdf": {"skill_id": "a/pdf", "revision_id": "r1"}})

    assert read_lock(root) == {"pdf": {"skill_id": "a/pdf", "revision_id": "r1"}}


def test_windows_cleanup_clears_the_read_only_flag(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(reviewed_install, "_WINDOWS", True)
    folder = tmp_path / "pdf.old-0123abcd"
    folder.mkdir()
    (folder / "SKILL.md").write_bytes(b"x")
    real_unlink = os.unlink
    refused: list[str] = []
    chmodded: list[str] = []
    real_chmod = os.chmod

    def unlink(path, *args, **kwargs):
        # Windows refuses read-only files until the flag is cleared.
        if str(path).endswith("SKILL.md") and not chmodded:
            refused.append(str(path))
            raise PermissionError(5, "Access is denied")
        return real_unlink(path, *args, **kwargs)

    def chmod(path, mode, *args, **kwargs):
        chmodded.append(str(path))
        return real_chmod(path, mode, *args, **kwargs)

    monkeypatch.setattr(os, "unlink", unlink)
    monkeypatch.setattr(os, "chmod", chmod)

    reviewed_install.remove_tree_quietly(folder)

    assert refused and chmodded and not folder.exists()


def test_cleanup_never_raises_whatever_rmtree_trips_on(tmp_path, monkeypatch) -> None:
    # On macOS/Linux rmtree's fd walk reports os.open failures too; retrying
    # those used to raise TypeError. Cleanup is best effort and must not raise.
    for windows in (True, False):
        monkeypatch.setattr(reviewed_install, "_WINDOWS", windows)
        folder = tmp_path / f"pdf.old-{'ab' if windows else 'cd'}12abcd"
        (folder / "sub").mkdir(parents=True)

        def boom(func, path, exc):
            raise TypeError("open() missing required argument 'flags'")

        def rmtree(path, *, onexc):
            onexc(os.open, str(path / "sub"), PermissionError(13, "denied"))
            boom(os.open, str(path), PermissionError(13, "denied"))

        monkeypatch.setattr(reviewed_install.shutil, "rmtree", rmtree)

        reviewed_install.remove_tree_quietly(folder)  # no exception


def test_windows_cleanup_never_follows_a_link(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(reviewed_install, "_WINDOWS", True)
    outside = tmp_path / "outside.txt"
    outside.write_bytes(b"x")
    link = tmp_path / "link"
    link.symlink_to(outside)
    chmodded: list[str] = []
    monkeypatch.setattr(os, "chmod", lambda path, mode, *a, **k: chmodded.append(str(path)))

    reviewed_install._clear_readonly_and_retry(os.unlink, str(link), PermissionError(5, "Access is denied"))

    assert chmodded == []


def test_recovery_still_restores_folders_staged_by_older_versions(tmp_path, monkeypatch) -> None:
    _settings(tmp_path, monkeypatch)
    root = _skills_root(tmp_path)
    staging, _ = skills_root_paths(root)
    old = staging / f"pdf.old-{'a' * 32}"  # the 32-hex name earlier versions used
    old.mkdir(parents=True)
    (old / "SKILL.md").write_bytes(SKILL_MD)

    recover_skill_installs(root)

    assert (root / "pdf" / "SKILL.md").read_bytes() == SKILL_MD


def test_one_install_lock_per_folder_whatever_the_path_case(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(reviewed_install.os.path, "normcase", lambda p: p.lower())  # Windows' normcase
    upper, lower = Path(str(tmp_path).upper()) / "skills", Path(str(tmp_path).lower()) / "skills"

    assert reviewed_install.root_lock(upper) is reviewed_install.root_lock(lower)
