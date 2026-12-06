from __future__ import annotations

import asyncio
import io
import tarfile
from pathlib import Path

import httpx2
import pytest
from fastapi import HTTPException
from local_runtime.schemas.skills import InstallSkillRequest
from local_runtime.settings import RuntimeSettings
from local_runtime.skills import http_router as skills_route
from local_runtime.skills.aif_archive import AifArchiveError
from local_runtime.skills.http_router import install_skill


def _settings(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> RuntimeSettings:
    monkeypatch.setenv("CAIRNLY_DATA_DIR", str(tmp_path / "data"))
    return RuntimeSettings(
        dev_mode=True,
        db_path=tmp_path / "db.sqlite",
        lock_path=tmp_path / "runtime.lock",
    )


def _tarball(entries: dict[str, bytes]) -> bytes:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        for name, content in entries.items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            tar.addfile(info, io.BytesIO(content))
    return out.getvalue()


class _NoopRegistry:
    async def get(self, _workspace_id: str):
        return None


class _NoopStore:
    async def list(self):
        return []


class _Gateway:
    def __init__(self, *, aif_path: str = "skills/code-review") -> None:
        self.aif_path = aif_path
        self.requests: list[tuple[str, str, dict | None]] = []

    async def request_json(self, *, method: str, path: str, json_body=None):
        self.requests.append((method, path, json_body))
        if method == "POST" and path == "/v1/store/skills/resolve-install":
            source = json_body["source"]
            item_id = json_body["item_id"]
            if source == "aif":
                return {
                    "source": source,
                    "item_id": item_id,
                    "install_type": "gitlab_archive",
                    "location": {
                        "base_url": "https://gitlab.example.test/fm_deploy/aif_skills",
                        "project_id": "fm_deploy%2Faif_skills",
                        "ref": "main",
                        "path": self.aif_path,
                    },
                }
            return {
                "source": source,
                "item_id": item_id,
                "install_type": "community_github" if source == "community" else "vercel_github",
            }
        return {"ok": True}


@pytest.mark.asyncio
async def test_yaml_install_dispatch_keeps_existing_download_logic(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    async def fake_resolve(_client, owner: str, repo: str, skill: str):
        assert (owner, repo, skill) == ("owner", "repo", "code-review")
        return "skills/code-review", [{"name": "SKILL.md", "type": "file"}]

    async def fake_download(_client, _owner, _repo, _src_path, _entries, dest: Path):
        dest.mkdir(parents=True, exist_ok=True)
        target = dest / "SKILL.md"
        target.write_text("# Skill\n", encoding="utf-8")
        return [str(target)]

    monkeypatch.setattr(skills_route, "_resolve_skill_path", fake_resolve)
    monkeypatch.setattr(skills_route, "_download_tree", fake_download)

    result = await install_skill(
        InstallSkillRequest(
            source="yaml",
            item_id="owner/repo@code-review",
            display_name="code-review",
            workspace_root=str(workspace),
        ),
        _Gateway(),
        _settings(tmp_path, monkeypatch),
        _NoopRegistry(),
        _NoopStore(),
    )

    assert result.ok is True
    assert (workspace / ".cairnly" / "skills" / "code-review" / "SKILL.md").exists()


@pytest.mark.asyncio
async def test_yaml_install_executes_marketplace_canonical_descriptor(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class CanonicalGateway(_Gateway):
        async def request_json(self, *, method: str, path: str, json_body=None):
            self.requests.append((method, path, json_body))
            if method == "POST" and path == "/v1/store/skills/resolve-install":
                return {
                    "source": "yaml",
                    "item_id": "owner/repo@code-review",
                    "install_type": "vercel_github",
                }
            return {"ok": True}

    async def fake_resolve(_client, owner: str, repo: str, skill: str):
        assert (owner, repo, skill) == ("owner", "repo", "code-review")
        return "skills/code-review", [{"name": "SKILL.md", "type": "file"}]

    async def fake_download(_client, _owner, _repo, _src_path, _entries, dest: Path):
        dest.mkdir(parents=True, exist_ok=True)
        target = dest / "SKILL.md"
        target.write_text("# Code Review\n", encoding="utf-8")
        return [str(target)]

    monkeypatch.setattr(skills_route, "_resolve_skill_path", fake_resolve)
    monkeypatch.setattr(skills_route, "_download_tree", fake_download)
    gateway = CanonicalGateway()

    result = await install_skill(
        InstallSkillRequest(
            source="yaml",
            item_id="db-review",
            display_name="code-review",
            target="global",
        ),
        gateway,
        _settings(tmp_path, monkeypatch),
        _NoopRegistry(),
        _NoopStore(),
    )

    assert result.ok is True
    assert gateway.requests[0][2] == {"source": "yaml", "item_id": "db-review"}
    assert gateway.requests[-1][2] == {
        "resource_type": "skill",
        "resource_id": "owner/repo@code-review",
        "source": "yaml",
    }


@pytest.mark.asyncio
async def test_workspace_install_refreshes_live_workspace(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace_root = (tmp_path / "workspace").resolve()
    workspace_root.mkdir()

    async def fake_resolve(_client, owner: str, repo: str, skill: str):
        assert (owner, repo, skill) == ("owner", "repo", "foo")
        return "skills/foo", [{"name": "SKILL.md", "type": "file"}]

    async def fake_download(_client, _owner, _repo, _src_path, _entries, dest: Path):
        dest.mkdir(parents=True, exist_ok=True)
        target = dest / "SKILL.md"
        target.write_text("# Foo\n", encoding="utf-8")
        return [str(target)]

    class LiveWorkspace:
        refresh_count = 0
        refresh_kinds = None

        async def refresh(self, kinds=None):
            self.refresh_count += 1
            self.refresh_kinds = kinds

    live_workspace = LiveWorkspace()
    live_workspace.workspace_root = workspace_root

    class Registry:
        async def get(self, workspace_id: str):
            assert workspace_id == "ws1"
            return live_workspace

    class Store:
        async def list(self):
            return []

    monkeypatch.setattr(skills_route, "_resolve_skill_path", fake_resolve)
    monkeypatch.setattr(skills_route, "_download_tree", fake_download)

    result = await install_skill(
        InstallSkillRequest(
            source="community",
            item_id="owner/repo/foo",
            display_name="foo",
            workspace_id="ws1",
            workspace_root=str(workspace_root),
            target="workspace",
        ),
        _Gateway(),
        _settings(tmp_path, monkeypatch),
        Registry(),
        Store(),
    )

    assert result.ok is True
    assert live_workspace.refresh_count == 1
    # A skill install refreshes only the skills category — live MCP sessions
    # must not be touched.
    from local_runtime.workspace.watch import ConfigChangeKind

    assert live_workspace.refresh_kinds == frozenset({ConfigChangeKind.skills})


@pytest.mark.asyncio
async def test_list_skills_reads_registered_workspace_when_not_live(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace_root = tmp_path / "workspace"
    skill_dir = workspace_root / ".cairnly" / "skills" / "foo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text("# Foo\n", encoding="utf-8")

    captured_directories: list[str] = []

    class Skill:
        name = "foo"
        description = "workspace skill"

    class FakeToolset:
        def __init__(self):
            skill = Skill()
            skill.uri = str(skill_dir / "SKILL.md")
            self.skills = {"foo": skill}

    class Registry:
        async def get(self, _workspace_id: str):
            return None

    class Row:
        id = "ws1"

    class Store:
        async def get(self, workspace_id: str):
            assert workspace_id == "ws1"
            row = Row()
            row.workspace_root = str(workspace_root.resolve())
            return row

    def fake_build_skills_toolset(directories: list[Path]):
        captured_directories.extend(str(directory) for directory in directories)
        return FakeToolset()

    monkeypatch.setattr(skills_route, "build_skills_toolset", fake_build_skills_toolset)

    skills = await skills_route.list_skills(Registry(), Store(), workspace_id="ws1")

    assert str((workspace_root / ".cairnly" / "skills").resolve()) in captured_directories
    assert skills[0].name == "foo"
    assert skills[0].scope == "workspace"


@pytest.mark.asyncio
async def test_community_install_downloads_from_source_repo(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def fake_resolve(_client, owner: str, repo: str, skill: str):
        assert (owner, repo, skill) == ("owner", "repo", "foo")
        return "skills/foo", [{"name": "SKILL.md", "type": "file"}]

    async def fake_download(_client, _owner, _repo, _src_path, _entries, dest: Path):
        dest.mkdir(parents=True, exist_ok=True)
        target = dest / "SKILL.md"
        target.write_text("# Foo\n", encoding="utf-8")
        return [str(target)]

    monkeypatch.setattr(skills_route, "_resolve_skill_path", fake_resolve)
    monkeypatch.setattr(skills_route, "_download_tree", fake_download)
    result = await install_skill(
        InstallSkillRequest(source="community", item_id="owner/repo/foo", display_name="foo", target="global"),
        _Gateway(),
        _settings(tmp_path, monkeypatch),
        _NoopRegistry(),
        _NoopStore(),
    )
    assert result.ok is True
    assert (tmp_path / "data" / "skills" / "foo" / "SKILL.md").read_text(encoding="utf-8") == "# Foo\n"


@pytest.mark.asyncio
async def test_skills_sh_install_goes_straight_to_github_without_the_marketplace(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def fake_resolve(_client, owner: str, repo: str, skill: str):
        assert (owner, repo, skill) == ("owner", "repo", "foo")
        return "skills/foo", [{"name": "SKILL.md", "type": "file"}]

    async def fake_download(_client, _owner, _repo, _src_path, _entries, dest: Path):
        dest.mkdir(parents=True, exist_ok=True)
        target = dest / "SKILL.md"
        target.write_text("# Foo\n", encoding="utf-8")
        return [str(target)]

    monkeypatch.setattr(skills_route, "_resolve_skill_path", fake_resolve)
    monkeypatch.setattr(skills_route, "_download_tree", fake_download)
    gateway = _Gateway()

    result = await _community(tmp_path, monkeypatch, "owner/repo/foo", "foo", gateway)

    assert result.ok is True
    assert gateway.requests == []


@pytest.mark.asyncio
async def test_skills_sh_install_refuses_an_id_that_is_not_a_github_skill_path(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    gateway = _Gateway()

    with pytest.raises(HTTPException) as exc:
        await _community(tmp_path, monkeypatch, "example.sh/helper", "helper", gateway)

    assert exc.value.status_code == 422
    assert gateway.requests == []


@pytest.mark.asyncio
async def test_resolve_skill_path_finds_nested_skill_folder() -> None:
    requested_paths: list[str] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        requested_paths.append(request.url.path)
        if request.url.path in {
            "/repos/owner/repo/contents/skills/caveman",
            "/repos/owner/repo/contents/agent-skills/caveman",
            "/repos/owner/repo/contents/caveman",
            "/repos/owner/repo/contents/",
        }:
            return httpx2.Response(404)
        if request.url.path == "/repos/owner/repo":
            return httpx2.Response(200, json={"default_branch": "main"})
        if request.url.path == "/repos/owner/repo/git/trees/main":
            assert request.url.params["recursive"] == "1"
            return httpx2.Response(200, json={
                "tree": [
                    {"type": "blob", "path": "README.md"},
                    {"type": "blob", "path": "skills/productivity/caveman/SKILL.md"},
                    {"type": "blob", "path": "skills/productivity/caveman/notes.md"},
                ],
            })
        if request.url.path == "/repos/owner/repo/contents/skills/productivity/caveman":
            return httpx2.Response(200, json=[
                {"name": "SKILL.md", "type": "file", "download_url": "https://raw.example/SKILL.md"},
            ])
        raise AssertionError(f"unexpected request: {request.url}")

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(handler)) as client:
        src_path, entries = await skills_route._resolve_skill_path(client, "owner", "repo", "caveman")

    assert src_path == "skills/productivity/caveman"
    assert entries[0]["name"] == "SKILL.md"
    assert "/repos/owner/repo/git/trees/main" in requested_paths


@pytest.mark.asyncio
async def test_resolve_skill_path_accepts_root_skill_file(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requested_paths: list[str] = []

    async def fake_list_dir(_client, _owner: str, _repo: str, path: str):
        requested_paths.append(path)
        if path == "":
            return [
                {"name": "SKILL.md", "type": "file", "download_url": "https://raw.example/SKILL.md"},
                {"name": "references", "type": "dir"},
            ]
        return None

    monkeypatch.setattr(skills_route, "_list_dir", fake_list_dir)

    async with httpx2.AsyncClient() as client:
        src_path, entries = await skills_route._resolve_skill_path(
            client, "op7418", "guizang-ppt-skill", "guizang-ppt-skill",
        )

    assert src_path == "."
    assert entries[0]["name"] == "SKILL.md"
    assert requested_paths == [
        "skills/guizang-ppt-skill",
        "agent-skills/guizang-ppt-skill",
        "guizang-ppt-skill",
        "",
    ]


@pytest.mark.asyncio
async def test_download_root_skill_tree_uses_clean_subpaths(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requested_paths: list[str] = []

    async def fake_list_dir(_client, _owner: str, _repo: str, path: str):
        requested_paths.append(path)
        assert path == "references"
        return [
            {"name": "themes.md", "type": "file", "download_url": "https://raw.example/themes.md"},
        ]

    class FakeClient:
        async def get(self, url: str):
            return httpx2.Response(200, content=f"# {url}\n".encode())

    monkeypatch.setattr(skills_route, "_list_dir", fake_list_dir)

    dest = tmp_path / "skill"
    written = await skills_route._download_tree(
        FakeClient(),
        "op7418",
        "guizang-ppt-skill",
        ".",
        [
            {"name": "SKILL.md", "type": "file", "download_url": "https://raw.example/SKILL.md"},
            {"name": "references", "type": "dir"},
        ],
        dest,
    )

    assert requested_paths == ["references"]
    assert (dest / "SKILL.md").exists()
    assert (dest / "references" / "themes.md").exists()
    assert len(written) == 2


@pytest.mark.asyncio
async def test_community_install_accepts_root_skill_file(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def fake_resolve(_client, owner: str, repo: str, skill: str):
        assert (owner, repo, skill) == ("op7418", "guizang-ppt-skill", "guizang-ppt-skill")
        return ".", [{"name": "SKILL.md", "type": "file"}]

    async def fake_download(_client, _owner, _repo, src_path: str, entries, dest: Path):
        assert src_path == "."
        assert entries == [{"name": "SKILL.md", "type": "file"}]
        dest.mkdir(parents=True, exist_ok=True)
        target = dest / "SKILL.md"
        target.write_text("# Guizang\n", encoding="utf-8")
        return [str(target)]

    monkeypatch.setattr(skills_route, "_resolve_skill_path", fake_resolve)
    monkeypatch.setattr(skills_route, "_download_tree", fake_download)

    result = await install_skill(
        InstallSkillRequest(
            source="community",
            item_id="op7418/guizang-ppt-skill/guizang-ppt-skill",
            display_name="guizang-ppt-skill",
            target="global",
        ),
        _Gateway(),
        _settings(tmp_path, monkeypatch),
        _NoopRegistry(),
        _NoopStore(),
    )

    assert result.ok is True
    assert (
        tmp_path / "data" / "skills" / "guizang-ppt-skill" / "SKILL.md"
    ).read_text(encoding="utf-8") == "# Guizang\n"


@pytest.mark.asyncio
async def test_community_install_uses_full_path_hint(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def fake_download(_client, _owner, _repo, src_path: str, entries, dest: Path):
        assert src_path == "skills/productivity/caveman"
        assert entries == [{"name": "SKILL.md", "type": "file"}]
        dest.mkdir(parents=True, exist_ok=True)
        target = dest / "SKILL.md"
        target.write_text("# Caveman\n", encoding="utf-8")
        return [str(target)]

    async def fake_list_dir(_client, owner: str, repo: str, path: str):
        assert (owner, repo, path) == ("owner", "repo", "skills/productivity/caveman")
        return [{"name": "SKILL.md", "type": "file"}]

    monkeypatch.setattr(skills_route, "_download_tree", fake_download)
    monkeypatch.setattr(skills_route, "_list_dir", fake_list_dir)

    result = await install_skill(
        InstallSkillRequest(
            source="community",
            item_id="owner/repo/skills/productivity/caveman",
            display_name="caveman",
            target="global",
        ),
        _Gateway(),
        _settings(tmp_path, monkeypatch),
        _NoopRegistry(),
        _NoopStore(),
    )

    assert result.ok is True
    assert (tmp_path / "data" / "skills" / "caveman" / "SKILL.md").read_text(encoding="utf-8") == "# Caveman\n"


@pytest.mark.asyncio
async def test_aif_install_dispatch_downloads_and_extracts_archive(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class FakeAifArchiveClient:
        def __init__(self, _settings):
            pass

        async def download_archive(self, **location):
            assert location["base_url"] == "https://gitlab.example.test/fm_deploy/aif_skills"
            assert location["project_id"] == "fm_deploy%2Faif_skills"
            assert location["ref"] == "main"
            path = location["path"]
            assert path == "skills/code-review"
            return _tarball({"aif_skills-main-skills-code-review/SKILL.md": b"# Code Review\n"})

    monkeypatch.setattr(skills_route, "AifArchiveClient", FakeAifArchiveClient)
    gateway = _Gateway()
    result = await install_skill(
        InstallSkillRequest(source="aif", item_id="skill/code-review", display_name="code-review", target="global"),
        gateway,
        _settings(tmp_path, monkeypatch),
        _NoopRegistry(),
        _NoopStore(),
    )

    assert result.ok is True
    assert (tmp_path / "data" / "skills" / "code-review" / "SKILL.md").read_text(encoding="utf-8") == "# Code Review\n"
    assert gateway.requests[0][:2] == (
        "POST",
        "/v1/store/skills/resolve-install",
    )
    assert gateway.requests[0][2] == {"source": "aif", "item_id": "skill/code-review"}
    assert gateway.requests[-1][0:2] == ("POST", "/v1/store/downloads")


@pytest.mark.asyncio
async def test_upstream_install_error_surfaces_clear_detail(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class FakeAifArchiveClient:
        def __init__(self, _settings):
            pass

        async def download_archive(self, **_location):
            raise AifArchiveError("AIF archive unreachable")

    monkeypatch.setattr(skills_route, "AifArchiveClient", FakeAifArchiveClient)

    with pytest.raises(HTTPException) as exc:
        await install_skill(
            InstallSkillRequest(source="aif", item_id="skill/missing", display_name="missing", target="global"),
            _Gateway(aif_path="skills/missing"),
            _settings(tmp_path, monkeypatch),
            _NoopRegistry(),
            _NoopStore(),
        )

    assert exc.value.status_code == 503
    assert "AIF archive unreachable" in exc.value.detail


# --- Community installs from one codeload archive ---------------------------


class _Codeload:
    """Serves one repo archive at codeload and fails anything else."""

    def __init__(self, archive: bytes, status: int = 200) -> None:
        self.archive, self.status = archive, status
        self.requests: list[httpx2.Request] = []

    def install(self, monkeypatch: pytest.MonkeyPatch) -> _Codeload:
        def handler(request: httpx2.Request) -> httpx2.Response:
            self.requests.append(request)
            if request.url.host != "codeload.github.com":
                raise AssertionError(f"unexpected request: {request.url}")
            return httpx2.Response(self.status, content=self.archive if self.status == 200 else b"", request=request)

        monkeypatch.setattr(
            skills_route,
            "make_http_client",
            lambda **kwargs: httpx2.AsyncClient(transport=httpx2.MockTransport(handler), **kwargs),
        )
        return self


def _repo(entries: dict[str, bytes]) -> bytes:
    return _tarball({f"repo-HEAD/{name}": content for name, content in entries.items()})


async def _community(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, item_id: str, name: str, gateway=None):
    return await install_skill(
        InstallSkillRequest(source="community", item_id=item_id, display_name=name, target="global"),
        gateway or _Gateway(),
        _settings(tmp_path, monkeypatch),
        _NoopRegistry(),
        _NoopStore(),
    )


@pytest.mark.asyncio
async def test_community_install_reads_one_codeload_archive_and_swaps_it_in(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    codeload = _Codeload(_repo({
        "README.md": b"root",
        "skills/productivity/caveman/SKILL.md": b"# Caveman\n",
        "skills/productivity/caveman/refs/a.md": b"a",
        "examples/caveman/notes.md": b"not a skill",
    })).install(monkeypatch)
    root = tmp_path / "data" / "skills"
    (root / "caveman").mkdir(parents=True)
    (root / "caveman" / "stale.md").write_text("old copy")
    written_to: list[Path] = []
    real_extract = skills_route.extract_to_directory

    def extract(files, destination: Path):
        written_to.append(destination)
        real_extract(files, destination)

    monkeypatch.setattr(skills_route, "extract_to_directory", extract)

    result = await _community(tmp_path, monkeypatch, "owner/repo/caveman", "caveman")

    (request,) = codeload.requests  # one download, no GitHub API calls
    assert str(request.url) == "https://codeload.github.com/owner/repo/tar.gz/HEAD"
    assert (root / "caveman" / "SKILL.md").read_bytes() == b"# Caveman\n"
    assert (root / "caveman" / "refs" / "a.md").read_bytes() == b"a"
    assert not (root / "caveman" / "stale.md").exists()
    assert sorted(result.files) == [str(root / "caveman" / "SKILL.md"), str(root / "caveman" / "refs" / "a.md")]
    # Files are downloaded outside the skills folder and its staging, then
    # staged and renamed in once.
    (workdir,) = written_to
    assert tmp_path / "data" not in workdir.parents
    assert list((tmp_path / "data" / ".staging").iterdir()) == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("entries", "item_id", "name", "expected"),
    [
        # skills/<name> wins over a deeper match.
        (
            {"skills/foo/SKILL.md": b"top", "plugins/x/skills/foo/SKILL.md": b"deep"},
            "owner/repo/foo",
            "foo",
            b"top",
        ),
        # A skill named after the repo can be the repo root.
        ({"SKILL.md": b"root", "references/themes.md": b"t"}, "owner/guizang/guizang", "guizang", b"root"),
        # A full path hint is used as given.
        (
            {"skills/foo/SKILL.md": b"top", "plugins/x/foo/SKILL.md": b"hinted"},
            "owner/repo/plugins/x/foo",
            "foo",
            b"hinted",
        ),
        # Vercel-style ids resolve the same way.
        ({"agent-skills/foo/SKILL.md": b"agent"}, "owner/repo@foo", "foo", b"agent"),
    ],
)
async def test_community_archive_install_finds_the_skill_folder_like_the_api_walk(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    entries: dict[str, bytes],
    item_id: str,
    name: str,
    expected: bytes,
) -> None:
    _Codeload(_repo(entries)).install(monkeypatch)

    await _community(tmp_path, monkeypatch, item_id, name)

    assert (tmp_path / "data" / "skills" / name / "SKILL.md").read_bytes() == expected


@pytest.mark.asyncio
async def test_a_skill_missing_from_the_archive_is_not_found_and_nothing_is_written(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _Codeload(_repo({"skills/other/SKILL.md": b"x"})).install(monkeypatch)

    with pytest.raises(HTTPException) as exc:
        await _community(tmp_path, monkeypatch, "owner/repo/skills/foo", "foo")

    assert exc.value.status_code == 404
    assert not (tmp_path / "data" / "skills" / "foo").exists()


def _walk_installs(monkeypatch: pytest.MonkeyPatch, content: str = "# per file\n") -> list[str]:
    """Stand-in for the per-file GitHub API walk; records the folder it walked."""
    walked: list[str] = []

    async def fake_resolve(_client, owner: str, repo: str, skill: str):
        return f"skills/{skill}", [{"name": "SKILL.md", "type": "file"}]

    async def fake_list_dir(_client, _owner, _repo, path: str):
        return [{"name": "SKILL.md", "type": "file"}]

    async def fake_download(_client, _owner, _repo, src_path, _entries, dest: Path):
        walked.append(src_path)
        (dest / "SKILL.md").write_text(content, encoding="utf-8")
        return [str(dest / "SKILL.md")]

    monkeypatch.setattr(skills_route, "_resolve_skill_path", fake_resolve)
    monkeypatch.setattr(skills_route, "_list_dir", fake_list_dir)
    monkeypatch.setattr(skills_route, "_download_tree", fake_download)
    return walked


def _archive_with(entries: list[tarfile.TarInfo | tuple[str, bytes]]) -> bytes:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        for entry in entries:
            if isinstance(entry, tarfile.TarInfo):
                tar.addfile(entry)
                continue
            name, content = entry
            info = tarfile.TarInfo(name)
            info.size = len(content)
            tar.addfile(info, io.BytesIO(content))
    return out.getvalue()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "archive",
    [
        # A symlink in the skill (the shared reader refuses it; the walk always installed these).
        _archive_with([
            ("repo-HEAD/skills/foo/SKILL.md", b"x"),
            (lambda link: (setattr(link, "type", tarfile.SYMTYPE), setattr(link, "linkname", "a.md"), link)[-1])(
                tarfile.TarInfo("repo-HEAD/skills/foo/alias.md")
            ),
        ]),
        # A file over the shared reader's 5 MB limit.
        _archive_with([("repo-HEAD/skills/foo/SKILL.md", b"x"), ("repo-HEAD/skills/foo/big.bin", b"0" * (5 * 1024 * 1024 + 1))]),
        # A name Windows can't store.
        _archive_with([("repo-HEAD/skills/foo/SKILL.md", b"x"), ("repo-HEAD/skills/foo/aux.md", b"x")]),
        # Not a readable archive at all.
        b"not a tarball",
    ],
    # Fixed ids: the gzip bytes carry a timestamp, and pytest-xdist workers must
    # collect identical test names.
    ids=["symlink", "file-over-5mb", "windows-name", "not-a-tarball"],
)
async def test_what_the_archive_reader_refuses_still_installs_through_the_walk(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    archive: bytes,
) -> None:
    _Codeload(archive).install(monkeypatch)
    walked = _walk_installs(monkeypatch)

    await _community(tmp_path, monkeypatch, "owner/repo/foo", "foo")

    assert walked == ["skills/foo"]
    assert (tmp_path / "data" / "skills" / "foo" / "SKILL.md").read_text(encoding="utf-8") == "# per file\n"


@pytest.mark.asyncio
async def test_a_path_escaping_the_skill_folder_is_refused_without_falling_back(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _Codeload(_archive_with([
        ("repo-HEAD/skills/foo/SKILL.md", b"x"),
        ("repo-HEAD/skills/foo/../../../../escape.md", b"x"),
    ])).install(monkeypatch)
    walked = _walk_installs(monkeypatch)

    with pytest.raises(HTTPException) as exc:
        await _community(tmp_path, monkeypatch, "owner/repo/foo", "foo")

    assert exc.value.status_code == 422 and walked == []
    assert not (tmp_path / "data" / "skills" / "foo").exists()


@pytest.mark.asyncio
async def test_a_hinted_folder_without_its_own_skill_md_still_installs(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _Codeload(_repo({"plugins/foo/docs/SKILL.md": b"nested", "plugins/foo/README.md": b"r"})).install(monkeypatch)
    walked = _walk_installs(monkeypatch)

    await _community(tmp_path, monkeypatch, "owner/repo/plugins/foo", "foo")

    assert walked == ["plugins/foo"]  # as before the archive: the walk installs what's there


@pytest.mark.asyncio
async def test_a_failed_file_in_the_walk_keeps_the_previous_folder(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _settings(tmp_path, monkeypatch)
    root = tmp_path / "data" / "skills"
    (root / "foo").mkdir(parents=True)
    (root / "foo" / "SKILL.md").write_text("previous")
    monkeypatch.setattr(skills_route, "MAX_ARCHIVE_BYTES", 10)
    _Codeload(_repo({"skills/foo/SKILL.md": b"x"})).install(monkeypatch)

    async def fake_resolve(_client, owner: str, repo: str, skill: str):
        return "skills/foo", [
            {"name": "SKILL.md", "type": "file", "download_url": "https://raw.example/SKILL.md"},
            {"name": "b.md", "type": "file", "download_url": "https://raw.example/b.md"},
        ]

    class FlakyClient:
        async def get(self, url: str):
            return httpx2.Response(200 if url.endswith("SKILL.md") else 500, content=b"new")

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            return None

    monkeypatch.setattr(skills_route, "_resolve_skill_path", fake_resolve)
    real_client = skills_route.make_http_client
    monkeypatch.setattr(
        skills_route,
        "make_http_client",
        lambda **kwargs: FlakyClient() if "headers" in kwargs else real_client(**kwargs),
    )

    with pytest.raises(HTTPException) as exc:
        await _community(tmp_path, monkeypatch, "owner/repo/foo", "foo")

    assert exc.value.status_code == 502
    assert (root / "foo" / "SKILL.md").read_text() == "previous"
    assert sorted(p.name for p in (root / "foo").iterdir()) == ["SKILL.md"]


@pytest.mark.asyncio
async def test_a_stale_lock_entry_is_dropped_before_a_legacy_copy_takes_the_name(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from local_runtime.skills import reviewed_install

    _settings(tmp_path, monkeypatch)
    root = (tmp_path / "data" / "skills").resolve()
    root.mkdir(parents=True)
    # The reviewed folder was deleted by hand; its lock entry stayed.
    reviewed_install._write_lock(root, {"foo": {"skill_id": "a/foo", "revision_id": "r1"}, "bar": {"skill_id": "a/bar"}})
    _Codeload(_repo({"skills/foo/SKILL.md": b"legacy"})).install(monkeypatch)

    await _community(tmp_path, monkeypatch, "owner/repo/foo", "foo")

    assert (root / "foo" / "SKILL.md").read_bytes() == b"legacy"
    assert set(reviewed_install.read_lock(root)) == {"bar"}


@pytest.mark.asyncio
async def test_a_too_large_archive_falls_back_to_the_per_file_walk(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    codeload = _Codeload(_repo({"skills/foo/SKILL.md": b"from archive"})).install(monkeypatch)
    monkeypatch.setattr(skills_route, "MAX_ARCHIVE_BYTES", 10)

    async def fake_resolve(_client, owner: str, repo: str, skill: str):
        return "skills/foo", [{"name": "SKILL.md", "type": "file"}]

    async def fake_download(_client, _owner, _repo, _src_path, _entries, dest: Path):
        (dest / "SKILL.md").write_text("# per file\n", encoding="utf-8")
        return [str(dest / "SKILL.md")]

    monkeypatch.setattr(skills_route, "_resolve_skill_path", fake_resolve)
    monkeypatch.setattr(skills_route, "_download_tree", fake_download)

    await _community(tmp_path, monkeypatch, "owner/repo/foo", "foo")

    assert len(codeload.requests) == 1
    assert (tmp_path / "data" / "skills" / "foo" / "SKILL.md").read_text(encoding="utf-8") == "# per file\n"


@pytest.mark.asyncio
async def test_legacy_install_waits_for_a_reviewed_install_and_rechecks_ownership(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from local_runtime.skills import reviewed_install

    _Codeload(_repo({"skills/foo/SKILL.md": b"unreviewed"})).install(monkeypatch)
    _settings(tmp_path, monkeypatch)
    root = (tmp_path / "data" / "skills").resolve()

    lock = reviewed_install.root_lock(root)
    await lock.acquire()
    legacy = asyncio.create_task(_community(tmp_path, monkeypatch, "owner/repo/foo", "foo"))
    await asyncio.sleep(0.05)
    assert not legacy.done()  # held back by the reviewed install's lock
    # Meanwhile the reviewed install swaps its folder in and claims it.
    (root / "foo").mkdir(parents=True)
    (root / "foo" / "SKILL.md").write_bytes(b"reviewed")
    reviewed_install._write_lock(root, {"foo": {"skill_id": "a/foo", "revision_id": "r1"}})
    lock.release()

    with pytest.raises(HTTPException) as exc:
        await legacy

    assert exc.value.status_code == 409 and exc.value.detail["code"] == "skill_name_taken"
    assert (root / "foo" / "SKILL.md").read_bytes() == b"reviewed"


@pytest.mark.asyncio
async def test_a_slow_legacy_download_does_not_block_a_reviewed_install(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from local_runtime.skills import reviewed_install
    from cairnly_sdk.skills import SkillFile, content_digest

    settings = _settings(tmp_path, monkeypatch)
    release = asyncio.Event()
    started = asyncio.Event()
    archive = _repo({"skills/foo/SKILL.md": b"legacy"})

    class SlowStream(httpx2.AsyncByteStream):
        async def __aiter__(self):
            started.set()
            await release.wait()
            yield archive

    def codeload(request: httpx2.Request) -> httpx2.Response:
        return httpx2.Response(200, stream=SlowStream(), request=request)

    monkeypatch.setattr(
        skills_route,
        "make_http_client",
        lambda **kwargs: httpx2.AsyncClient(transport=httpx2.MockTransport(codeload), **kwargs),
    )
    pdf_md = b"---\nname: pdf\ndescription: x\n---\n"
    pinned = _tarball({"skills-aaaaaaa/skills/pdf/SKILL.md": pdf_md})
    monkeypatch.setattr(
        reviewed_install,
        "make_http_client",
        lambda **kwargs: httpx2.AsyncClient(
            transport=httpx2.MockTransport(lambda request: httpx2.Response(200, content=pinned, request=request)), **kwargs
        ),
    )
    commit = "a" * 40

    class ReviewedGateway:
        async def request_json(self, *, method: str, path: str, json_body=None):
            if path == "/v1/store/skills/resolve-install":
                return {
                    "skill_id": "a/pdf", "install_name": "pdf", "display_name": "PDF", "revision_id": "rev_1",
                    "install_type": "upstream_pinned",
                    "upstream": {
                        "kind": "github_repo", "host": "github.com", "repo": "a/skills", "commit_sha": commit,
                        "source_path": "skills/pdf",
                        "archive_url": f"https://codeload.github.com/a/skills/tar.gz/{commit}",
                        "content_digest": content_digest([SkillFile("SKILL.md", pdf_md)]),
                    },
                }
            return {"ok": True}

    legacy = asyncio.create_task(_community(tmp_path, monkeypatch, "owner/repo/foo", "foo"))
    await asyncio.wait_for(started.wait(), 5)
    # The legacy download is still in flight; the reviewed install finishes anyway.
    reviewed = await asyncio.wait_for(
        install_skill(
            InstallSkillRequest(skill_id="a/pdf", display_name="PDF", target="global"),
            ReviewedGateway(), settings, _NoopRegistry(), _NoopStore(),
        ),
        timeout=5,
    )
    assert reviewed.ok and not legacy.done()
    release.set()
    assert (await legacy).ok
    root = tmp_path / "data" / "skills"
    assert (root / "foo" / "SKILL.md").read_bytes() == b"legacy"
    assert (root / "pdf" / "SKILL.md").read_bytes() == pdf_md
