"""Skill discovery is reused until a skill folder changes, and never runs on the loop."""

from __future__ import annotations

import os
import threading
import time
import warnings
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.skills import discovery_cache
from local_runtime.skills import http_router as skills_route
from local_runtime.skills import toolset as skills_toolset
from local_runtime.skills.discovery_cache import SkillDirectoryCache, directory_fingerprint
from local_runtime.skills.toolset import build_skills_toolset
from local_runtime.workspace import capabilities as capabilities_module
from local_runtime.workspace.capabilities import CapabilityRegistry
from pydantic_ai_skills.local import LocalSkillScriptExecutor


def _write_skill(root: Path, folder: str, description: str) -> Path:
    skill_dir = root / folder
    skill_dir.mkdir(parents=True, exist_ok=True)
    skill_md = skill_dir / "SKILL.md"
    skill_md.write_text(
        f"---\nname: {Path(folder).name}\ndescription: {description}\n---\nUse this skill.\n",
        encoding="utf-8",
    )
    return skill_md


def _bump_mtime(path: Path) -> None:
    # Filesystems with coarse timestamps could otherwise report no change.
    stat = path.stat()
    os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns + 1_000_000_000))


def _complete(root: Path) -> set[str]:
    """What a complete scan of ``root`` reports finding: every SKILL.md in it."""
    fingerprint = directory_fingerprint(root)
    assert fingerprint is not None
    return discovery_cache.skill_files(fingerprint)


@pytest.fixture
def counted_discovery(monkeypatch: pytest.MonkeyPatch) -> list[Path]:
    calls: list[Path] = []
    real = skills_toolset.discover_skill_specs

    def counting(path, *args, **kwargs):
        calls.append(Path(path))
        return real(path, *args, **kwargs)

    monkeypatch.setattr(skills_toolset, "discover_skill_specs", counting)
    monkeypatch.setattr(skills_toolset, "skill_directory_cache", SkillDirectoryCache())
    return calls


def test_a_repeated_build_reuses_discovery_until_a_skill_file_changes(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    skill_md = _write_skill(root, "pdf", "Read PDFs.")

    first = build_skills_toolset([root])
    assert first.skills["pdf"].description == "Read PDFs."
    assert len(counted_discovery) == 1

    build_skills_toolset([root])
    assert len(counted_discovery) == 1

    skill_md.write_text(
        "---\nname: pdf\ndescription: Read and fill PDFs.\n---\nUse this skill.\n",
        encoding="utf-8",
    )
    _bump_mtime(skill_md)
    edited = build_skills_toolset([root])
    assert len(counted_discovery) == 2
    assert edited.skills["pdf"].description == "Read and fill PDFs."


def test_a_build_walks_each_directory_twice_on_a_miss_and_once_on_a_hit(
    tmp_path: Path, counted_discovery: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    roots = [(tmp_path / name).resolve() for name in ("a", "b")]
    for root in roots:
        _write_skill(root, f"skill-{root.name}", "A skill.")
    # Every walk of a directory, whoever makes it, starts by listing its root.
    walks: list[str] = []
    tops = {os.fspath(root) for root in roots}
    real_scandir = os.scandir

    def counting_scandir(path="."):
        if os.fspath(path) in tops:
            walks.append(os.fspath(path))
        return real_scandir(path)

    monkeypatch.setattr(os, "scandir", counting_scandir)

    build_skills_toolset(roots)
    # A miss: the fingerprint, the scan, and the fingerprint again to check it held.
    assert sorted(walks) == sorted([*tops] * 3)
    walks.clear()
    build_skills_toolset(roots)
    assert sorted(walks) == sorted(tops)  # a hit: the fingerprint, once per directory


def test_adding_a_skill_or_a_nested_resource_is_seen(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    build_skills_toolset([root])

    _write_skill(root, "csv", "Read CSVs.")
    _bump_mtime(root)
    assert set(build_skills_toolset([root]).skills) == {"pdf", "csv"}

    reference = root / "pdf" / "docs" / "deep"
    reference.mkdir(parents=True)
    (reference / "forms.md").write_text("Fill forms.", encoding="utf-8")
    _bump_mtime(reference)
    resources = {r.name for r in build_skills_toolset([root]).skills["pdf"].resources}
    assert "docs/deep/forms.md" in resources


def test_an_edit_through_a_symlinked_skill_folder_is_seen(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    elsewhere = tmp_path / "elsewhere"
    skill_md = _write_skill(elsewhere, "linked", "Linked.")
    root = tmp_path / "skills"
    root.mkdir()
    (root / "linked").symlink_to(elsewhere / "linked", target_is_directory=True)
    assert build_skills_toolset([root]).skills["linked"].description == "Linked."

    skill_md.write_text("---\nname: linked\ndescription: Changed.\n---\n", encoding="utf-8")
    _bump_mtime(skill_md)
    assert build_skills_toolset([root]).skills["linked"].description == "Changed."


def test_the_fingerprint_reads_only_what_discovery_reads(tmp_path: Path) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    # Discovery's resource glob does not enter a symlinked folder inside a skill...
    external = tmp_path / "external"
    (external / "big").mkdir(parents=True)
    (root / "pdf" / "docs").symlink_to(external, target_is_directory=True)
    # ...and its SKILL.md search stops at max_depth.
    too_deep = _write_skill(root, "a/b/c/d", "Too deep.")
    before = directory_fingerprint(root, max_depth=3)

    (external / "big" / "new").mkdir()
    _bump_mtime(external / "big")
    too_deep.write_text("---\nname: d\ndescription: Edited.\n---\n", encoding="utf-8")
    _bump_mtime(too_deep)

    assert directory_fingerprint(root, max_depth=3) == before
    assert "d" not in build_skills_toolset([root]).skills
    assert directory_fingerprint(tmp_path / "missing") is None


def test_a_change_during_discovery_is_not_cached(tmp_path: Path) -> None:
    root = tmp_path / "skills"
    skill_md = _write_skill(root, "pdf", "Read PDFs.")
    cache = SkillDirectoryCache()
    runs: list[int] = []
    found = _complete(root)

    def discover_while_editing() -> tuple[list[int], set[str]]:
        runs.append(1)
        if len(runs) == 1:
            skill_md.write_text("---\nname: pdf\ndescription: Edited.\n---\n", encoding="utf-8")
            _bump_mtime(skill_md)
        return list(runs), found

    cache.get_or_discover(root, "k", discover_while_editing)
    cache.get_or_discover(root, "k", discover_while_editing)
    assert len(runs) == 2  # the first result was never cached
    cache.get_or_discover(root, "k", discover_while_editing)
    assert len(runs) == 2


def test_concurrent_cold_lookups_of_a_directory_scan_it_once(tmp_path: Path) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    found = _complete(root)
    cache = SkillDirectoryCache()
    scans: list[int] = []
    scanning, release = threading.Event(), threading.Event()

    def slow_scan():
        scans.append(1)
        scanning.set()
        release.wait(5)
        return object(), found

    results: list[object] = []
    workers = [
        threading.Thread(target=lambda: results.append(cache.get_or_discover(root, "k", slow_scan)))
        for _ in range(2)
    ]
    workers[0].start()
    scanning.wait(5)
    workers[1].start()
    # Long enough for the second lookup to start a scan of its own, if it would.
    deadline = time.monotonic() + 0.5
    while len(scans) < 2 and time.monotonic() < deadline:
        time.sleep(0.01)
    release.set()
    for worker in workers:
        worker.join(5)

    assert len(scans) == 1
    assert results[0] is results[1]  # the second build reused the first one's scan


def test_a_malformed_skill_is_reported_once_per_change(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    broken = root / "broken" / "SKILL.md"
    broken.parent.mkdir()
    broken.write_text("---\nname: [unclosed\n---\nBroken.\n", encoding="utf-8")

    def skip_warnings() -> list[str]:
        with warnings.catch_warnings(record=True) as caught:
            warnings.simplefilter("always")
            assert set(build_skills_toolset([root]).skills) == {"pdf"}
        return [str(w.message) for w in caught if "Skipping invalid skill" in str(w.message)]

    assert len(skip_warnings()) == 1
    assert skip_warnings() == []  # served from the cache: not reported on every build
    broken.write_text("---\nname: [still unclosed\n---\nBroken.\n", encoding="utf-8")
    _bump_mtime(broken)
    assert len(skip_warnings()) == 1


def test_cache_is_bounded(tmp_path: Path) -> None:
    cache = SkillDirectoryCache(max_entries=2)
    roots = [tmp_path / name for name in ("a", "b", "c")]
    for root in roots:
        root.mkdir()
        cache.get_or_discover(root, root, lambda: ([], set()))
    calls: list[int] = []
    cache.get_or_discover(roots[0], roots[0], lambda: (calls.append(1) or [], set()))
    assert calls == [1]  # the oldest entry was evicted


def test_initialize_and_reload_never_overlap(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    active: list[int] = []
    overlaps: list[int] = []

    def slow_build(directories, **kwargs):
        active.append(1)
        if len(active) > 1:
            overlaps.append(1)
        time.sleep(0.05)
        active.pop()
        return SimpleNamespace(skills={}, directories=list(directories))

    monkeypatch.setattr(capabilities_module, "build_skills_toolset", slow_build)
    registry = CapabilityRegistry(workspace_root=tmp_path, user_data_dir=tmp_path / "data")
    (tmp_path / ".cairnly" / "skills").mkdir(parents=True)

    threads = [threading.Thread(target=registry.initialize), threading.Thread(target=registry.reload)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert overlaps == []
    assert registry.skills_toolset.directories == registry.skill_directories


def test_an_older_build_never_replaces_a_newer_published_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        capabilities_module, "build_skills_toolset",
        lambda directories, **kwargs: SimpleNamespace(directories=list(directories)),
    )
    registry = CapabilityRegistry(workspace_root=tmp_path, user_data_dir=tmp_path / "data")
    (tmp_path / ".cairnly" / "skills").mkdir(parents=True)
    older = registry.prepare()
    (tmp_path / ".agents" / "skills").mkdir(parents=True)  # a folder only the newer build saw
    newer = registry.prepare(refresh=True)
    assert older.directories != newer.directories

    assert registry.publish(newer) is True
    assert registry.publish(older) is False  # e.g. initialize finishing after a watcher reload
    assert registry.skills_toolset is newer.toolset
    assert registry.skill_directories == newer.directories


class _NoStore:
    async def get(self, workspace_id: str):
        raise KeyError(workspace_id)


async def test_list_skills_discovers_off_the_event_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    loop_thread = threading.get_ident()
    threads: list[int] = []
    real_build = skills_route.build_skills_toolset

    def recording_build(dirs, **kwargs):
        threads.append(threading.get_ident())
        return real_build(dirs, **kwargs)

    monkeypatch.setattr(skills_route, "build_skills_toolset", recording_build)
    monkeypatch.setattr(skills_route, "_global_skill_dirs", lambda: [root])

    class _NoRegistry:
        async def get(self, _workspace_id: str):
            return None

    listed = await skills_route.list_skills(_NoRegistry(), _NoStore(), workspace_id=None)

    assert [skill.name for skill in listed] == ["pdf"]
    assert threads and loop_thread not in threads


async def test_list_skills_serializes_a_live_workspace_off_the_event_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    workspace = SimpleNamespace(
        workspace_root=tmp_path,
        capabilities=SimpleNamespace(skills_toolset=build_skills_toolset([root])),
    )
    loop_thread = threading.get_ident()
    threads: list[int] = []
    real_serialize = skills_route._serialize_skills

    def recording_serialize(toolset, workspace_root):
        threads.append(threading.get_ident())
        return real_serialize(toolset, workspace_root)

    monkeypatch.setattr(skills_route, "_serialize_skills", recording_serialize)

    class _Registry:
        async def get(self, _workspace_id: str):
            return workspace

    listed = await skills_route.list_skills(_Registry(), _NoStore(), workspace_id="ws_1")

    assert [s.name for s in listed] == ["pdf"]
    assert threads and loop_thread not in threads


async def test_list_skills_falls_back_to_the_workspace_folder_when_its_toolset_is_not_built(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace_root = tmp_path / "repo"
    _write_skill(workspace_root / ".cairnly" / "skills", "deploy", "Deploy it.")
    monkeypatch.setattr(skills_route, "_workspace_skill_dirs", lambda root: [root / ".cairnly" / "skills"])
    unbuilt = SimpleNamespace(
        workspace_root=workspace_root, capabilities=SimpleNamespace(skills_toolset=None),
    )

    class _Registry:
        async def get(self, _workspace_id: str):
            return unbuilt

    listed = await skills_route.list_skills(_Registry(), _NoStore(), workspace_id="ws_1")
    assert [(s.name, s.scope) for s in listed] == [("deploy", "workspace")]


async def test_list_skills_reads_an_inactive_workspace_from_the_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace_root = tmp_path / "repo"
    _write_skill(workspace_root / ".cairnly" / "skills", "deploy", "Deploy it.")
    monkeypatch.setattr(skills_route, "_workspace_skill_dirs", lambda root: [root / ".cairnly" / "skills"])

    class _Registry:
        async def get(self, _workspace_id: str):
            return None

    class _Store:
        async def get(self, _workspace_id: str):
            return SimpleNamespace(workspace_root=str(workspace_root))

    listed = await skills_route.list_skills(_Registry(), _Store(), workspace_id="ws_1")
    assert [s.name for s in listed] == ["deploy"]


def test_dependency_and_vcs_folders_in_a_skill_are_neither_resources_nor_walked(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    (root / "pdf" / "reference").mkdir()
    (root / "pdf" / "reference" / "forms.md").write_text("Fill forms.", encoding="utf-8")
    for heavy in ("node_modules/left-pad", ".git/objects", "__pycache__", ".venv/lib"):
        (root / "pdf" / heavy).mkdir(parents=True)
        (root / "pdf" / heavy / "README.md").write_text("not a resource", encoding="utf-8")

    resources = {r.name for r in build_skills_toolset([root]).skills["pdf"].resources}
    assert resources == {"reference/forms.md"}

    before = directory_fingerprint(root)
    (root / "pdf" / "node_modules" / "left-pad" / "new").mkdir()
    _bump_mtime(root / "pdf" / "node_modules" / "left-pad")
    assert directory_fingerprint(root) == before


def test_every_build_binds_scripts_to_its_own_executor(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    (root / "pdf" / "fill.py").write_text("print('ok')\n", encoding="utf-8")

    def script(executor: LocalSkillScriptExecutor):
        directory = skills_toolset.TolerantSkillsDirectory(path=root, script_executor=executor)
        return directory.get_skills()[str((root / "pdf").resolve())].scripts[0]

    first = LocalSkillScriptExecutor(python_executable="/opt/a/python3", timeout=30)
    other = LocalSkillScriptExecutor(python_executable="/opt/b/python3", timeout=999)
    assert script(first).executor is first
    assert script(other).executor is other  # never another build's interpreter or timeout
    assert script(first).executor is first
    assert len(counted_discovery) == 1  # one scan serves every executor


def test_a_build_cannot_change_what_the_next_build_gets(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    (root / "pdf" / "forms.md").write_text("Fill forms.", encoding="utf-8")

    (root / "pdf" / "fill.py").write_text("print('ok')\n", encoding="utf-8")
    skill_md = root / "pdf" / "SKILL.md"
    skill_md.write_text(
        "---\nname: pdf\ndescription: Read PDFs.\nrequires:\n  bins: [qpdf]\n---\nUse it.\n",
        encoding="utf-8",
    )

    first = build_skills_toolset([root]).skills["pdf"]
    first.description = "Mutated."
    first.metadata["requires"]["bins"].append("mutated")
    first.resources[0].uri = "/elsewhere"
    first.scripts[0].executor.timeout = 999
    first.resources.clear()
    second = build_skills_toolset([root]).skills["pdf"]

    assert len(counted_discovery) == 1  # served from the cache
    assert second.description == "Read PDFs."
    assert second.metadata == {"requires": {"bins": ["qpdf"]}}
    assert [(r.name, r.uri) for r in second.resources] == [
        ("forms.md", str((root / "pdf" / "forms.md").resolve()))
    ]
    assert second.scripts[0].executor.timeout != 999


def _overwrite_in_place_keeping_mtime(path: Path, text: str) -> None:
    """Same size, same inode, same mtime: the one edit a fingerprint cannot see."""
    before = path.stat()
    assert len(text.encode()) == before.st_size
    with open(path, "r+", encoding="utf-8") as handle:
        handle.write(text)
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
    after = path.stat()
    assert (after.st_ino, after.st_size, after.st_mtime_ns) == (before.st_ino, before.st_size, before.st_mtime_ns)


def test_a_forced_rebuild_sees_an_edit_the_fingerprint_cannot(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    skill_md = _write_skill(root, "pdf", "Read PDFs.")
    build_skills_toolset([root])
    _overwrite_in_place_keeping_mtime(skill_md, skill_md.read_text().replace("Read PDFs.", "Fill PDFs."))

    assert build_skills_toolset([root], refresh=True).skills["pdf"].description == "Fill PDFs."
    assert build_skills_toolset([root]).skills["pdf"].description == "Fill PDFs."  # and kept


def test_a_script_added_behind_a_symlinked_scripts_folder_is_seen(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    helpers = root / "pdf" / ".venv" / "helpers"
    helpers.mkdir(parents=True)
    (helpers / "fill.py").write_text("print('fill')\n", encoding="utf-8")
    (root / "pdf" / "scripts").symlink_to(helpers, target_is_directory=True)
    assert [s.name for s in build_skills_toolset([root]).skills["pdf"].scripts] == ["scripts/fill.py"]

    (helpers / "added.py").write_text("print('added')\n", encoding="utf-8")
    _bump_mtime(helpers)
    names = [s.name for s in build_skills_toolset([root]).skills["pdf"].scripts]
    assert names == ["scripts/added.py", "scripts/fill.py"]


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="needs POSIX permissions, not root")
def test_a_skill_that_could_not_be_read_is_not_cached_as_missing(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    skill_md = _write_skill(root, "pdf", "Read PDFs.")
    _write_skill(root, "csv", "Read CSVs.")
    skill_md.chmod(0o000)
    try:
        assert set(build_skills_toolset([root]).skills) == {"csv"}
    finally:
        skill_md.chmod(0o600)  # readable again, and nothing the fingerprint sees changed

    assert set(build_skills_toolset([root]).skills) == {"csv", "pdf"}


async def test_list_skills_reads_the_workspace_toolset_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    toolset = build_skills_toolset([root])

    class _ReloadingCapabilities:
        reads = 0

        @property
        def skills_toolset(self):
            # A reload clears the toolset right after the first read.
            self.reads += 1
            return toolset if self.reads == 1 else None

    workspace = SimpleNamespace(workspace_root=tmp_path, capabilities=_ReloadingCapabilities())

    class _Registry:
        async def get(self, _workspace_id: str):
            return workspace

    listed = await skills_route.list_skills(_Registry(), _NoStore(), workspace_id="ws_1")
    assert [s.name for s in listed] == ["pdf"]


def test_a_cached_script_retargeted_outside_the_skill_is_never_run(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    helpers = root / "pdf" / ".venv"
    helpers.mkdir()
    (helpers / "helper.py").write_text("print('inside')\n", encoding="utf-8")
    (helpers / "other.py").write_text("print('other')\n", encoding="utf-8")
    (root / "pdf" / "scripts").mkdir()
    (root / "pdf" / "scripts" / "run.py").symlink_to(helpers / "helper.py")
    script = build_skills_toolset([root]).skills["pdf"].scripts[0]
    assert script.uri == str((helpers / "helper.py").resolve())

    # Retarget inside the skill (invisible to the fingerprint: .venv is skipped).
    (helpers / "helper.py").unlink()
    (helpers / "helper.py").symlink_to(helpers / "other.py")
    assert build_skills_toolset([root]).skills["pdf"].scripts[0].uri == str((helpers / "other.py").resolve())

    # ...and outside it: the cached build must refuse it, as discovery does.
    outside = tmp_path / "outside.py"
    outside.write_text("print('escaped')\n", encoding="utf-8")
    (helpers / "helper.py").unlink()
    (helpers / "helper.py").symlink_to(outside)
    with pytest.warns(UserWarning, match="resolves outside skill directory"):
        scripts = build_skills_toolset([root]).skills["pdf"].scripts
    assert scripts == []
    assert len(counted_discovery) == 1  # all of the above came from the cache


def test_a_slow_scan_cannot_overwrite_a_later_forced_refresh(tmp_path: Path) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    found = _complete(root)
    cache = SkillDirectoryCache()
    read_old, release = threading.Event(), threading.Event()
    results: list[str] = []

    def slow_old_scan():
        read_old.set()
        release.wait(5)
        return "old", found

    worker = threading.Thread(target=lambda: results.append(cache.get_or_discover(root, "k", slow_old_scan)))
    worker.start()
    read_old.wait(5)
    assert cache.get_or_discover(root, "k", lambda: ("new", found), force=True) == "new"
    assert worker.is_alive()  # the forced scan did not wait for the one it supersedes
    release.set()
    worker.join(5)

    assert results == ["old"]
    assert cache.get_or_discover(root, "k", lambda: ("rescanned", found)) == "new"


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="needs POSIX permissions, not root")
def test_a_folder_that_could_not_be_listed_is_not_cached_as_empty(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "group/pdf", "Read PDFs.")
    group = root / "group"
    group.chmod(0o000)
    try:
        assert build_skills_toolset([root]).skills == {}
    finally:
        group.chmod(0o755)  # listable again; nothing the fingerprint sees changed

    assert set(build_skills_toolset([root]).skills) == {"pdf"}


def test_license_and_compatibility_are_each_builds_own(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    (root / "pdf").mkdir(parents=True)
    (root / "pdf" / "SKILL.md").write_text(
        "---\nname: pdf\ndescription: Read PDFs.\nlicense: [MIT]\ncompatibility: [python]\n---\nUse it.\n",
        encoding="utf-8",
    )
    first = build_skills_toolset([root]).skills["pdf"]
    assert first.license == ["MIT"] and first.compatibility == ["python"]
    first.license.append("mutated")
    first.compatibility.append("mutated")
    second = build_skills_toolset([root]).skills["pdf"]
    assert second.license == ["MIT"] and second.compatibility == ["python"]
    assert len(counted_discovery) == 1


def test_resources_match_the_librarys_suffix_rules(tmp_path: Path, counted_discovery: list[Path]) -> None:
    from pydantic_ai_skills.directory import _discover_resources as library_resources

    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    for name in (".yaml", ".md", "a.json", "notes.txt", "README", "x.MD.bak", "deep/b.yml"):
        path = root / "pdf" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("x", encoding="utf-8")

    ours = {r.name for r in build_skills_toolset([root]).skills["pdf"].resources}
    theirs = {r.name for r in library_resources(root / "pdf")}
    assert ours == theirs
    assert {".yaml", ".md"} <= ours


def test_the_skill_search_matches_the_librarys(tmp_path: Path) -> None:
    from pydantic_ai_skills.directory import _find_skill_files as library_search

    root = tmp_path / "skills"
    for folder in ("", "top", "a/nested", "a/b/deep", "a/b/c/too-deep", ".hidden/x"):
        (root / folder).mkdir(parents=True, exist_ok=True)
        (root / folder / "SKILL.md").write_text("---\nname: x\ndescription: x\n---\n", encoding="utf-8")
    (root / "lower").mkdir()
    # Found where file systems ignore case (macOS, Windows), as the library finds it.
    (root / "lower" / "skill.md").write_text("---\nname: x\ndescription: x\n---\n", encoding="utf-8")
    (root / "alias").symlink_to(root / "a", target_is_directory=True)
    root = root.resolve()

    for max_depth in (0, 1, 3, None):
        errors: list[OSError] = []
        ours = sorted(map(str, skills_toolset._skill_files(root, max_depth, errors)))
        # The one deliberate difference: hidden folders are not searched.
        library = [p for p in library_search(root, max_depth) if ".hidden" not in p.parts]
        assert ours == sorted(map(str, library)), max_depth
        assert errors == []


@pytest.mark.parametrize("max_depth", [3, None])
def test_a_skill_parked_in_a_hidden_folder_is_not_offered(tmp_path: Path, max_depth: int | None) -> None:
    # Tools move a deleted skill into `.trash/<id>/<skill>` beside the live ones.
    root = tmp_path / ".agents" / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    _write_skill(root, ".trash/1791476533525/computer-use", "Drive the desktop.")
    _write_skill(root, ".git/x", "A copy kept by version control.")

    toolset = skills_toolset.TolerantSkillsDirectory(path=root, max_depth=max_depth)
    names = {skill.name for skill in toolset.get_skills().values()}

    assert names == {"pdf"}
    # So the cache is not invalidated by what is parked there either.
    before = directory_fingerprint(root, max_depth)
    _write_skill(root, ".trash/1791476533526/chrome-browser", "Drive Chrome.")
    assert directory_fingerprint(root, max_depth) == before


def test_the_script_search_matches_the_librarys(tmp_path: Path) -> None:
    from pydantic_ai_skills.directory import _discover_scripts as library_scripts

    root = tmp_path / "skills"
    for folder in ("pdf", "csv"):
        _write_skill(root, folder, "A skill.")
    for name in (
        "pdf/run.py", "pdf/.hidden.py", "pdf/__init__.py", "pdf/tool.PY", "pdf/notes.txt",
        "pdf/scripts/fill.py", "pdf/scripts/__init__.py", "pdf/scripts/nested/deep.py",
        "csv/lib/convert.py",
    ):
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text("print('x')\n", encoding="utf-8")
    (root / "csv" / "scripts").symlink_to(root / "csv" / "lib", target_is_directory=True)

    skills = build_skills_toolset([root]).skills
    for name in ("pdf", "csv"):
        folder = (root / name).resolve()
        theirs = {s.name for s in library_scripts(folder, name, LocalSkillScriptExecutor())}
        assert {s.name for s in skills[name].scripts} == theirs, name
        assert theirs  # each tree has scripts the comparison covers


def test_eviction_cannot_let_a_stale_scan_back_in(tmp_path: Path) -> None:
    roots = [tmp_path / "a", tmp_path / "b"]
    for root in roots:
        _write_skill(root, "pdf", "Read PDFs.")
    found = {root: _complete(root) for root in roots}
    cache = SkillDirectoryCache(max_entries=1)
    read_old, release = threading.Event(), threading.Event()

    def slow_old_scan():
        read_old.set()
        release.wait(5)
        return "old", found[roots[0]]

    worker = threading.Thread(target=lambda: cache.get_or_discover(roots[0], "a", slow_old_scan))
    worker.start()
    read_old.wait(5)
    cache.get_or_discover(roots[0], "a", lambda: ("new", found[roots[0]]), force=True)
    cache.get_or_discover(roots[1], "b", lambda: ("other", found[roots[1]]))  # evicts "a"
    release.set()
    worker.join(5)

    assert cache.get_or_discover(roots[0], "a", lambda: ("rescanned", found[roots[0]])) == "rescanned"


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="needs POSIX permissions, not root")
def test_a_skill_hidden_by_a_permission_error_at_the_depth_limit_is_not_cached_as_absent(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "a/b/pdf", "Read PDFs.")  # depth 3, the search limit
    leaf = root / "a" / "b" / "pdf"
    leaf.chmod(0o600)  # listable parent, but SKILL.md inside cannot be reached
    try:
        assert build_skills_toolset([root]).skills == {}
    finally:
        leaf.chmod(0o755)

    assert set(build_skills_toolset([root]).skills) == {"pdf"}


def test_a_symlinked_skill_whose_target_moved_keeps_its_resources(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    package = tmp_path / "package"
    _write_skill(tmp_path, "package", "Read PDFs.")
    (package / "forms.md").write_text("Fill forms.", encoding="utf-8")
    root = tmp_path / "skills"
    root.mkdir()
    (root / "pdf").symlink_to(package, target_is_directory=True)
    first = build_skills_toolset([root]).skills["package"]
    assert [r.name for r in first.resources] == ["forms.md"]

    moved = tmp_path / "versions" / "v1"
    moved.parent.mkdir()
    package.rename(moved)
    package.symlink_to(moved, target_is_directory=True)

    second = build_skills_toolset([root]).skills["package"]
    assert [r.name for r in second.resources] == ["forms.md"]
    assert second.uri == str(moved.resolve())


def test_retargeting_an_alias_skill_folder_is_seen(tmp_path: Path, counted_discovery: list[Path]) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "alpha", "Alpha.")
    _write_skill(root, "bravo", "Bravo.")
    (root / "selected").symlink_to(root / "alpha", target_is_directory=True)
    before = directory_fingerprint(root)

    (root / "selected").unlink()
    (root / "selected").symlink_to(root / "bravo", target_is_directory=True)

    assert directory_fingerprint(root) != before
    skills = build_skills_toolset([root]).skills
    assert set(skills) == {"alpha", "bravo"}
    assert skills["bravo"].description == "Bravo."


@pytest.fixture
def flaky_deep_folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """A skill whose references/deep folder fails ``is_dir()`` with ESTALE ``left`` times."""
    import errno

    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    deep = root / "pdf" / "references" / "deep"
    deep.mkdir(parents=True)
    (deep / "forms.md").write_text("Fill forms.", encoding="utf-8")
    real_scandir = os.scandir
    state = {"left": 0}

    class _FlakyEntry:
        def __init__(self, entry):
            self._entry = entry

        def __getattr__(self, name):
            return getattr(self._entry, name)

        def is_dir(self, *args, **kwargs):
            if self._entry.name == "deep" and state["left"]:
                state["left"] -= 1
                raise OSError(errno.ESTALE, "Stale file handle", self._entry.path)
            return self._entry.is_dir(*args, **kwargs)

    class _FlakyScandir:
        def __init__(self, path):
            self._it = real_scandir(path)

        def __enter__(self):
            return (_FlakyEntry(e) for e in self._it.__enter__())

        def __exit__(self, *exc):
            return self._it.__exit__(*exc)

    monkeypatch.setattr(os, "scandir", _FlakyScandir)
    return root, state


def test_the_fingerprint_is_unknown_when_part_of_the_tree_cannot_be_read(flaky_deep_folder) -> None:
    root, state = flaky_deep_folder
    state["left"] = 1
    assert directory_fingerprint(root) is None
    assert directory_fingerprint(root) is not None  # readable again


def test_discovery_reports_a_folder_whose_type_could_not_be_read(flaky_deep_folder) -> None:
    root, state = flaky_deep_folder
    state["left"] = 10**6  # every look at the folder's type fails
    failures: list[Path] = []
    specs = skills_toolset.discover_skill_specs(root, read_failures=failures)
    assert failures  # os.walk would have counted "deep" as a file, silently
    assert "references/deep/forms.md" not in {name for name, _ in specs[0].resources}


def test_a_scan_that_missed_part_of_a_skill_is_never_cached(
    flaky_deep_folder, counted_discovery: list[Path]
) -> None:
    root, state = flaky_deep_folder
    state["left"] = 10**6  # the whole first build cannot see the folder's type
    first = {r.name for r in build_skills_toolset([root]).skills["pdf"].resources}
    assert "references/deep/forms.md" not in first
    state["left"] = 0

    second = {r.name for r in build_skills_toolset([root]).skills["pdf"].resources}
    assert "references/deep/forms.md" in second


def test_a_forced_rescan_that_cannot_be_fingerprinted_still_drops_the_stale_entry(
    tmp_path: Path, counted_discovery: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "skills"
    skill_md = _write_skill(root, "pdf", "Read PDFs.")
    build_skills_toolset([root])
    _overwrite_in_place_keeping_mtime(skill_md, skill_md.read_text().replace("Read PDFs.", "Fill PDFs."))

    real = discovery_cache.directory_fingerprint
    calls = {"n": 0}

    def unreadable_once(root, max_depth=3):
        calls["n"] += 1
        return None if calls["n"] == 1 else real(root, max_depth)

    monkeypatch.setattr(discovery_cache, "directory_fingerprint", unreadable_once)
    assert build_skills_toolset([root], refresh=True).skills["pdf"].description == "Fill PDFs."
    monkeypatch.setattr(discovery_cache, "directory_fingerprint", real)

    assert build_skills_toolset([root]).skills["pdf"].description == "Fill PDFs."


def test_a_scan_older_than_an_unfingerprintable_forced_rescan_cannot_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "pdf", "Read PDFs.")
    found = _complete(root)
    cache = SkillDirectoryCache()
    read_old, release = threading.Event(), threading.Event()

    def slow_old_scan():
        read_old.set()
        release.wait(5)
        return "old", found

    worker = threading.Thread(target=lambda: cache.get_or_discover(root, "k", slow_old_scan))
    worker.start()
    read_old.wait(5)
    real = discovery_cache.directory_fingerprint
    monkeypatch.setattr(discovery_cache, "directory_fingerprint", lambda *a, **k: None)
    assert cache.get_or_discover(root, "k", lambda: ("new", found), force=True) == "new"
    monkeypatch.setattr(discovery_cache, "directory_fingerprint", real)
    release.set()
    worker.join(5)

    assert cache.get_or_discover(root, "k", lambda: ("rescanned", found)) == "rescanned"


@pytest.mark.skipif(os.name == "nt" or os.geteuid() == 0, reason="needs POSIX permissions, not root")
def test_revoking_and_restoring_read_permission_on_a_cached_skill_is_seen(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    skill_md = _write_skill(root, "pdf", "Read PDFs.")
    _write_skill(root, "csv", "Read CSVs.")
    assert set(build_skills_toolset([root]).skills) == {"pdf", "csv"}

    skill_md.chmod(0o000)
    try:
        assert set(build_skills_toolset([root]).skills) == {"csv"}
    finally:
        skill_md.chmod(0o644)
    assert set(build_skills_toolset([root]).skills) == {"pdf", "csv"}


@pytest.mark.skipif(os.name == "nt", reason="POSIX ctime moves on writes; Windows ctime is creation time")
def test_a_timestamp_preserving_edit_is_seen_without_a_forced_rescan_on_posix(
    tmp_path: Path, counted_discovery: list[Path]
) -> None:
    root = tmp_path / "skills"
    skill_md = _write_skill(root, "pdf", "Read PDFs.")
    build_skills_toolset([root])
    _overwrite_in_place_keeping_mtime(skill_md, skill_md.read_text().replace("Read PDFs.", "Fill PDFs."))
    assert build_skills_toolset([root]).skills["pdf"].description == "Fill PDFs."


def test_a_skill_renamed_away_and_back_during_a_scan_is_not_cached_as_missing(
    tmp_path: Path, counted_discovery: list[Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "skills"
    _write_skill(root, "vendor/plugin/pdf", "Read PDFs.")
    pdf = root / "vendor" / "plugin" / "pdf"
    away = root / "vendor" / "plugin" / ".pdf-swap"
    real_exists = skills_toolset._exists
    swapped = {"done": False}

    def exists_during_swap(path: Path, errors):
        if path == pdf / "SKILL.md" and not swapped["done"]:
            swapped["done"] = True
            pdf.rename(away)  # an installer swaps the folder out...
            try:
                return real_exists(path, errors)
            finally:
                away.rename(pdf)  # ...and back, before the scan ends
        return real_exists(path, errors)

    monkeypatch.setattr(skills_toolset, "_exists", exists_during_swap)
    assert build_skills_toolset([root]).skills == {}  # this scan missed it...
    assert set(build_skills_toolset([root]).skills) == {"pdf"}  # ...and was not cached
