from __future__ import annotations

import asyncio
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from fastapi import Depends, FastAPI
from local_runtime.deps import get_workspace_store, require_auth_token
from local_runtime.filesystem.http_router import router
from local_runtime.filesystem.service import MAX_WRITE_BYTES, revision

BASE = "/api/workspaces/ws_editor/filesystem"


@pytest.fixture
async def client(tmp_path: Path):
    root = tmp_path / "project"
    root.mkdir()

    class Store:
        async def get(self, workspace_id):
            if workspace_id != "ws_editor":
                raise KeyError(workspace_id)
            return SimpleNamespace(workspace_root=str(root))

    app = FastAPI()
    app.state.expected_auth_token = "test-editor-token"
    app.include_router(router, dependencies=[Depends(require_auth_token)])
    app.dependency_overrides[get_workspace_store] = Store
    # No SessionManager or WorkspaceRegistry is initialized by these routes.
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test",
        headers={"Authorization": "Bearer test-editor-token"},
    ) as client:
        yield client, root


async def preview(client, path):
    response = await client.get(BASE + "/preview", params={"path": path})
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.asyncio
async def test_auth_and_registration_are_required(client):
    http, _ = client
    denied = await http.get(BASE + "/capabilities", headers={"Authorization": "Bearer wrong"})
    assert denied.status_code == 401
    missing = await http.get(BASE.replace("ws_editor", "unknown") + "/capabilities")
    assert missing.status_code == 404
    assert (await http.get(BASE + "/capabilities")).json()["version"] == 1


@pytest.mark.asyncio
async def test_utf8_edit_save_retry_conflict_and_line_endings(client):
    http, root = client
    original = b"\xef\xbb\xbfhello\r\nworld\r\n"
    (root / "test.py").write_bytes(original)
    read = await preview(http, "test.py")
    assert read["revision"] == revision(original)
    assert read["content"].encode("utf-8") == original
    headers = {"X-Cairnly-File-Revision": read["revision"]}
    next_content = read["content"].replace("hello", "hello 🌍")
    saved = await http.put(BASE + "/content", params={"path": "test.py"}, content=next_content, headers=headers)
    assert saved.json()["status"] == "saved"
    assert (root / "test.py").read_bytes() == next_content.encode()
    retry = await http.put(BASE + "/content", params={"path": "test.py"}, content=next_content, headers=headers)
    assert retry.json()["status"] == "saved"
    (root / "test.py").write_text("external")
    conflict = await http.put(BASE + "/content", params={"path": "test.py"}, content="mine", headers=headers)
    assert conflict.json() == {"status": "conflict", "path": "test.py", "currentRevision": revision(b"external")}
    assert (root / "test.py").read_text() == "external"


@pytest.mark.asyncio
async def test_simultaneous_writes_are_serialized(client):
    http, root = client
    (root / "file.cpp").write_text("base")
    async def write(content):
        return await http.put(BASE + "/content", params={"path": "file.cpp"}, content=content, headers={"X-Cairnly-File-Revision": revision(b"base")})
    results = await asyncio.gather(write("first"), write("second"))
    assert sorted(result.json()["status"] for result in results) == ["conflict", "saved"]
    winner = next(i for i, result in enumerate(results) if result.json()["status"] == "saved")
    assert (root / "file.cpp").read_text() == ["first", "second"][winner]
    assert not list(root.glob(".cairnly-save-*"))


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["../secret", "/etc/passwd", "C:/secret", "..\\secret", "bad\x00name"])
async def test_paths_cannot_escape(client, path):
    http, _ = client
    for route in ("preview", "children", "resolve", "content"):
        assert (await http.get(BASE + "/" + route, params={"path": path})).status_code == 403


@pytest.mark.asyncio
async def test_symlink_escape_is_rejected_for_all_operations(client):
    http, root = client
    outside = root.parent / "outside"
    outside.mkdir()
    (outside / "secret.py").write_text("private")
    (root / "escape").symlink_to(outside, target_is_directory=True)
    for route in ("preview", "resolve", "content"):
        response = await http.get(BASE + "/" + route, params={"path": "escape/secret.py"})
        assert response.status_code == 403
    assert (await http.get(BASE + "/children", params={"path": "escape"})).status_code == 403
    assert (await http.post(BASE + "/directories", json={"parentPath": "escape", "name": "new"})).status_code == 403
    assert (await http.put(BASE + "/content", params={"path": "escape/secret.py"}, content="oops", headers={"X-Cairnly-File-Revision": revision(b"private")})).status_code == 403
    assert (await http.get(BASE + "/children")).json()["entries"] == []
    assert (outside / "secret.py").read_text() == "private"


@pytest.mark.asyncio
async def test_listing_creation_and_limits(client):
    http, root = client
    (root / "a.py").write_text("a")
    (root / ".hidden").write_text("h")
    created = await http.post(BASE + "/directories", json={"parentPath": "", "name": "src"})
    assert created.status_code == 201
    assert created.json()["entry"]["path"] == "src"
    children = (await http.get(BASE + "/children")).json()
    assert [entry["name"] for entry in children["entries"]] == ["src", "a.py"]
    assert children["parent"] is None
    assert (await http.get(BASE + "/children", params={"path": "src"})).json()["parent"] == ""
    assert (await http.get(BASE + "/children", params={"limit": 1})).json()["truncated"]
    assert (await http.get(BASE + "/children", params={"limit": 0})).status_code == 422
    assert (await http.post(BASE + "/directories", json={"name": "../bad"})).status_code == 400


@pytest.mark.asyncio
async def test_git_index_preserves_names_and_honors_ignores(client):
    http, root = client
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    (root / ".gitignore").write_text("ignored/\n")
    (root / "ignored").mkdir()
    (root / "ignored" / "output.py").write_text("x")
    # Exercise git's quoting/Unicode handling with names the host can create.
    names = ["hello world.py", "中文.cpp", "brackets [1].py"]
    if os.name != "nt":
        names += ['quote".cpp', "line\nbreak.py"]
    for name in names:
        (root / name).write_text("x")
    result = (await http.get(BASE + "/index")).json()
    assert result["source"] == "git"
    assert set(result["paths"]) == set(names)
    assert (await http.get(BASE + "/index", params={"limit": 2})).json()["truncated"]


@pytest.mark.asyncio
async def test_binary_large_missing_and_media_previews(client):
    http, root = client
    (root / "invalid.py").write_bytes(b"\xff\xfe")
    (root / "binary.py").write_bytes(b"a\0b")
    (root / "big.py").write_text("12345")
    (root / "photo.png").write_bytes(b"not decoded as text")
    assert (await preview(http, "invalid.py"))["kind"] == "binary"
    assert (await preview(http, "binary.py"))["kind"] == "binary"
    assert (await preview(http, "absent"))["kind"] == "missing"
    assert (await preview(http, "photo.png"))["kind"] == "image"
    assert (await http.get(BASE + "/preview", params={"path": "big.py", "maxBytes": 4})).json()["kind"] == "large"


@pytest.mark.asyncio
async def test_range_streams_and_binary_saves(client):
    http, root = client
    content = bytes(range(256))
    (root / "sheet.xlsx").write_bytes(content)
    for header, expected in [(None, content), ("bytes=1-5", content[1:6]), ("bytes=-3", content[-3:]), ("bytes=250-", content[250:])]:
        response = await http.get(BASE + "/content", params={"path": "sheet.xlsx"}, headers={"Range": header} if header else {})
        assert response.status_code == (206 if header else 200)
        assert response.content == expected
        assert int(response.headers["content-length"]) == len(expected)
    for invalid in ["bytes=999-", "bytes=-0", "bytes=6-2", "bytes=0-1,3-4", "bytes=" + "9" * 5000 + "-", "bytes=-" + "9" * 5000]:
        response = await http.get(BASE + "/content", params={"path": "sheet.xlsx"}, headers={"Range": invalid})
        assert response.status_code == 416
        assert response.headers["content-range"] == "bytes */256"
    response = await http.put(BASE + "/content", params={"path": "sheet.xlsx"}, content=b"\x00new\xff", headers={"X-Cairnly-File-Revision": revision(content)})
    assert response.json()["status"] == "saved"
    assert (root / "sheet.xlsx").read_bytes() == b"\x00new\xff"


@pytest.mark.asyncio
async def test_save_validation_and_mode_preservation(client):
    http, root = client
    (root / "run.sh").write_text("old")
    (root / "run.sh").chmod(0o755)
    request = {"params": {"path": "run.sh"}, "headers": {"X-Cairnly-File-Revision": revision(b"old")}}
    assert (await http.put(BASE + "/content", content=b"a" * (MAX_WRITE_BYTES + 1), **request)).status_code == 413
    assert (root / "run.sh").read_text() == "old"
    assert (await http.put(BASE + "/content", params={"path": "run.sh"}, content="x", headers={"X-Cairnly-File-Revision": "invalid"})).status_code == 400
    assert (await http.put(BASE + "/content", content="new", **request)).json()["status"] == "saved"
    if os.name != "nt":
        assert (root / "run.sh").stat().st_mode & 0o777 == 0o755


@pytest.mark.asyncio
async def test_directory_listing_uses_git_ignore_rules(client):
    http, root = client
    subprocess.run(['git', 'init', '-q', str(root)], check=True)
    (root / '.gitignore').write_text('*.log\ncache/\n!keep.log\n')
    ignored_names = ['debug.log', 'space name.log', '日志.log']
    if os.name != 'nt':
        ignored_names.append('line\nbreak.log')
    for name in ['keep.log', 'tracked.log', *ignored_names]:
        (root / name).write_text('sample')
    (root / 'cache').mkdir()
    (root / 'cache' / 'entry.txt').write_text('cached')
    (root / 'src').mkdir()
    (root / 'src' / '.gitignore').write_text('*.tmp\n!keep.tmp\n')
    (root / 'src' / 'ignored.tmp').write_text('ignored')
    (root / 'src' / 'keep.tmp').write_text('included')
    subprocess.run(['git', '-C', str(root), 'add', '-f', 'tracked.log'], check=True)
    response = await http.get(BASE + '/children', params={'includeHidden': True})
    entries = {entry['path']: entry for entry in response.json()['entries']}
    for path in [*ignored_names, 'cache']:
        assert entries[path]['gitIgnored'] is True
    for path in ['keep.log', 'tracked.log', 'src']:
        assert entries[path]['gitIgnored'] is False
    nested = await http.get(BASE + '/children', params={'path': 'src'})
    assert {entry['name']: entry['gitIgnored'] for entry in nested.json()['entries']} == {
        'ignored.tmp': True, 'keep.tmp': False,
    }
    cached = await http.get(BASE + '/children', params={'path': 'cache'})
    assert cached.json()['entries'][0]['gitIgnored'] is True
    (root / '.gitignore').write_text('')
    refreshed = await http.get(BASE + '/children')
    assert next(entry for entry in refreshed.json()['entries'] if entry['name'] == 'debug.log')['gitIgnored'] is False


@pytest.mark.asyncio
async def test_git_metadata_is_classified_separately_from_ignored_files(client):
    http, root = client
    subprocess.run(['git', 'init', '-q', str(root)], check=True)
    (root / '.gitignore').write_text('*.log\n')
    (root / 'debug.log').write_text('ignored')
    (root / '.github').mkdir()
    response = await http.get(BASE + '/children', params={'includeHidden': True})
    entries = {entry['path']: entry for entry in response.json()['entries']}
    assert entries['.git']['gitMetadata'] is True
    assert entries['.git'].get('gitIgnored', False) is False
    assert entries['debug.log']['gitIgnored'] is True
    assert entries['.gitignore']['gitMetadata'] is False
    assert entries['.github']['gitMetadata'] is False
    nested = await http.get(BASE + '/children', params={'path': '.git', 'includeHidden': True})
    assert nested.json()['entries']
    assert all(entry['gitMetadata'] for entry in nested.json()['entries'])


@pytest.mark.asyncio
async def test_git_metadata_file_in_nested_worktree_is_classified(client):
    http, root = client
    nested = root / 'nested'
    nested.mkdir()
    (nested / '.git').write_text('gitdir: /external/repo/.git/worktrees/nested\n')
    (nested / 'file.py').write_text('pass')
    response = await http.get(BASE + '/children', params={'path': 'nested', 'includeHidden': True})
    entries = {entry['name']: entry for entry in response.json()['entries']}
    assert entries['.git']['kind'] == 'file'
    assert entries['.git']['gitMetadata'] is True
    assert entries['file.py']['gitMetadata'] is False


@pytest.mark.asyncio
async def test_initial_listing_detects_directory_local_ignore_rules(client):
    http, root = client
    subprocess.run(['git', 'init', '-q', str(root)], check=True)
    for name, rule in [('.mypy_cache', '*\n'), ('partial-cache', '*.log\n')]:
        directory = root / name
        directory.mkdir()
        (directory / '.gitignore').write_text(rule)
        (directory / 'cache.log').write_text('cached')
    # No child listing or expansion has happened yet.
    response = await http.get(BASE + '/children', params={'includeHidden': True})
    entries = {entry['path']: entry for entry in response.json()['entries']}
    assert entries['.mypy_cache']['gitIgnored'] is True
    assert entries['partial-cache']['gitIgnored'] is False


@pytest.mark.asyncio
async def test_ignore_timeout_kills_process_and_keeps_listing(client, monkeypatch):
    from unittest.mock import Mock

    from git import Git

    http, root = client
    (root / 'file.py').write_text('pass')
    process = Mock()
    process.communicate.side_effect = [subprocess.TimeoutExpired('git', 2), (b'', b'')]
    monkeypatch.setattr(Git, 'execute', lambda *args, **kwargs: SimpleNamespace(proc=process))
    response = await http.get(BASE + '/children')
    assert response.status_code == 200
    assert response.json()['entries'][0]['name'] == 'file.py'
    assert 'gitIgnored' not in response.json()['entries'][0]
    process.kill.assert_called_once_with()
    assert process.communicate.call_count == 2
    assert process.communicate.call_args_list[0].kwargs == {'timeout': 2}


@pytest.mark.asyncio
async def test_ignore_detection_failure_does_not_break_listing(client, monkeypatch):
    from git import Git
    http, root = client
    (root / 'file.py').write_text('pass')
    def unavailable(*args, **kwargs):
        raise FileNotFoundError('git unavailable')
    monkeypatch.setattr(Git, 'execute', unavailable)
    response = await http.get(BASE + '/children')
    assert response.status_code == 200
    assert response.json()['entries'][0]['name'] == 'file.py'
    assert 'gitIgnored' not in response.json()['entries'][0]


@pytest.mark.asyncio
async def test_content_search_groups_matches_and_respects_git_and_boundaries(client, tmp_path, monkeypatch):
    from local_runtime.harness.local_files import LocalFiles
    calls = []
    original_grep = LocalFiles.grep_raw
    def shared_grep(self, pattern, **kwargs):
        calls.append(kwargs['path'])
        return original_grep(self, pattern, **kwargs)
    monkeypatch.setattr(LocalFiles, 'grep_raw', shared_grep)
    http, root = client
    subprocess.run(['git', 'init', '-q', str(root)], check=True)
    (root / '.gitignore').write_text('ignored.txt\n')
    (root / 'ignored.txt').write_text('needle')
    (root / 'source.py').write_text('😀 needle NEEDLE\nneedles\n')
    (root / 'binary.dat').write_bytes(b'needle\0binary')
    outside = tmp_path / 'outside.txt'
    outside.write_text('needle secret')
    (root / 'external.txt').symlink_to(outside)
    result = (await http.get(BASE + '/search', params={'query': 'needle'})).json()
    assert [file['path'] for file in result['files']] == ['source.py']
    assert result['count'] == 3
    assert str(root / 'source.py') in calls
    assert str(root / 'ignored.txt') not in calls
    match = result['files'][0]['matches'][0]
    assert match['line'] == 1 and match['column'] == 4
    assert match['start'] == 3 and match['end'] == 9
    exact = (await http.get(BASE + '/search', params={'query': 'needle', 'caseSensitive': True, 'wholeWord': True})).json()
    assert exact['count'] == 1
    capped = (await http.get(BASE + '/search', params={'query': 'needle', 'limit': 1})).json()
    assert capped['count'] == 1 and capped['truncated'] is True
    assert (await http.get(BASE + '/search', params={'query': ''})).status_code == 422
    assert (await http.get(BASE + '/search', params={'query': 'x' * 513})).status_code == 422
    unauthenticated = await http.get(BASE + '/search', params={'query': 'needle'}, headers={'Authorization': 'Bearer wrong'})
    assert unauthenticated.status_code == 401


@pytest.mark.asyncio
async def test_content_search_treats_regex_as_literal_and_skips_large_files(client):
    http, root = client
    (root / 'literal.txt').write_text('[test].*\n')
    (root / 'large.txt').write_bytes(b'x' * (1024 * 1024 + 1))
    result = (await http.get(BASE + '/search', params={'query': '[test].*'})).json()
    assert result['count'] == 1
    assert result['files'][0]['path'] == 'literal.txt'
    assert result['skippedFiles'] == 1
