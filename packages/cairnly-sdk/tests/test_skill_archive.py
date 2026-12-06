from __future__ import annotations

import gzip
import hashlib
import io
import tarfile
import zipfile

import pytest

from cairnly_sdk.skills import (
    SkillArchiveError,
    SkillArchiveLimits,
    SkillFile,
    content_digest,
    extract_to_directory,
    find_skill_folders,
    license_digest,
    pack_skill_archive,
    read_skill_archive,
    read_skill_archives,
    read_skill_zip,
    select_license_files,
    skill_folders_in,
)

SKILL_MD = b"---\nname: demo\ndescription: d\n---\n"

# Byte-format test vectors. The runtime and Marketplace must both produce these
# exact values; changing the format means a new header version, not new vectors.
VECTOR_FILES = (
    SkillFile("SKILL.md", SKILL_MD),
    SkillFile("scripts/run.py", b"print(1)\n", True),
    SkillFile("résumé.md", b"x"),
)
VECTOR_CONTENT_DIGEST = "sha256:69553aa173cf101de50be640716d570f374ecd5c8908c7ace065628839a58d78"
VECTOR_LICENSE_DIGEST = "sha256:72b7c3733442d4cb8a282db84900b8dad6d0ef108b4fc452faafd8425cff0230"
VECTOR_EMPTY_LICENSE_DIGEST = "sha256:c7cd0c8815e6b3cc12b5819c584dbb68b143397447a91b799e8c19d4a11acef8"
# sha256 of the tar inside pack_skill_archive(VECTOR_FILES). Pinned on the
# uncompressed tar: the deflate bytes around it depend on the zlib build.
VECTOR_TAR_SHA256 = "3595aab93718c664db54d58d93699f407140ed1ff7abefa862c3bd1a820bbb5d"


def _tar(entries: list[tuple[str, bytes | None, str]], *, gz: bool = True) -> bytes:
    """entries: (name, data, kind) with kind in reg|dir|sym|hard|fifo|exec."""
    buffer = io.BytesIO()
    mode = "w:gz" if gz else "w"
    with tarfile.open(fileobj=buffer, mode=mode) as tar:
        for name, data, kind in entries:
            info = tarfile.TarInfo(name)
            if kind in ("reg", "exec"):
                info.size = len(data or b"")
                info.mode = 0o755 if kind == "exec" else 0o644
                tar.addfile(info, io.BytesIO(data or b""))
            elif kind == "dir":
                info.type = tarfile.DIRTYPE
                tar.addfile(info)
            elif kind == "sym":
                info.type = tarfile.SYMTYPE
                info.linkname = "SKILL.md"
                tar.addfile(info)
            elif kind == "hard":
                info.type = tarfile.LNKTYPE
                info.linkname = "SKILL.md"
                tar.addfile(info)
            elif kind == "fifo":
                info.type = tarfile.FIFOTYPE
                tar.addfile(info)
    return buffer.getvalue()


def test_digest_vectors_are_stable() -> None:
    assert content_digest(VECTOR_FILES) == VECTOR_CONTENT_DIGEST
    assert license_digest([SkillFile("LICENSE", b"MIT License\n")]) == VECTOR_LICENSE_DIGEST
    assert license_digest([]) == VECTOR_EMPTY_LICENSE_DIGEST


def test_digest_ignores_input_order_but_not_mode_or_bytes() -> None:
    reordered = tuple(reversed(VECTOR_FILES))
    assert content_digest(reordered) == VECTOR_CONTENT_DIGEST
    flipped = (SkillFile("SKILL.md", SKILL_MD), SkillFile("scripts/run.py", b"print(1)\n", False))
    assert content_digest(flipped) != content_digest(
        (SkillFile("SKILL.md", SKILL_MD), SkillFile("scripts/run.py", b"print(1)\n", True))
    )


def test_reading_an_archive_reproduces_the_vectors() -> None:
    data = _tar(
        [
            ("SKILL.md", SKILL_MD, "reg"),
            ("scripts/run.py", b"print(1)\n", "exec"),
            ("résumé.md", b"x", "reg"),
        ]
    )

    contents = read_skill_archive(io.BytesIO(data))
    assert content_digest(contents.files) == VECTOR_CONTENT_DIGEST
    assert {f.path: f.executable for f in contents.files}["scripts/run.py"] is True


def test_pack_skill_archive_vector_is_byte_stable() -> None:
    packed = pack_skill_archive(VECTOR_FILES)
    assert hashlib.sha256(gzip.decompress(packed)).hexdigest() == VECTOR_TAR_SHA256
    # Deterministic within one build: the same files give the same bytes.
    assert pack_skill_archive(tuple(reversed(VECTOR_FILES))) == packed
    # gzip header: magic, deflate, no flags (so no file name), mtime 0.
    assert packed[:4] == b"\x1f\x8b\x08\x00" and packed[4:8] == b"\x00\x00\x00\x00"
    with tarfile.open(fileobj=io.BytesIO(packed)) as tar:
        members = tar.getmembers()
    assert [m.name for m in members] == ["SKILL.md", "résumé.md", "scripts/run.py"]
    assert {(m.mtime, m.uid, m.gid, m.uname, m.gname, m.isreg()) for m in members} == {(0, 0, 0, "", "", True)}
    assert [m.mode for m in members] == [0o644, 0o644, 0o755]


def test_runtimes_read_our_copy_back_to_the_same_digest() -> None:
    contents = read_skill_archive(io.BytesIO(pack_skill_archive(VECTOR_FILES)), source_path="", strip_root=False)
    assert content_digest(contents.files) == VECTOR_CONTENT_DIGEST
    assert contents.files == tuple(sorted(VECTOR_FILES, key=lambda f: f.path.encode()))
    assert contents.root_license_files == ()


@pytest.mark.parametrize("path", ["./SKILL.md", "/abs", "a//b", "../x"])
def test_pack_refuses_paths_that_would_not_round_trip(path: str) -> None:
    with pytest.raises(SkillArchiveError):
        pack_skill_archive((SkillFile(path, b"x"),))


def test_reads_only_the_skill_folder_and_strips_repo_root() -> None:
    archive = _tar(
        [
            ("repo-abc/", None, "dir"),
            ("repo-abc/LICENSE", b"MIT License\n", "reg"),
            ("repo-abc/README.md", b"root readme", "reg"),
            ("repo-abc/skills/other/SKILL.md", SKILL_MD, "reg"),
            ("repo-abc/skills/demo/SKILL.md", SKILL_MD, "reg"),
            ("repo-abc/skills/demo/ref/notes.md", b"n", "reg"),
            ("repo-abc/skills/demo/.git/config", b"c", "reg"),
            ("repo-abc/skills/other/link", None, "sym"),
        ]
    )
    contents = read_skill_archive(io.BytesIO(archive), source_path="skills/demo", strip_root=True)

    assert [f.path for f in contents.files] == ["SKILL.md", "ref/notes.md"]
    assert [f.path for f in contents.root_license_files] == ["LICENSE"]
    assert [f.path for f in select_license_files(contents)] == ["LICENSE"]


def test_own_license_wins_over_repo_root_license() -> None:
    archive = _tar(
        [
            ("r/LICENSE", b"root", "reg"),
            ("r/s/SKILL.md", SKILL_MD, "reg"),
            ("r/s/LICENSE.txt", b"own", "reg"),
        ]
    )
    contents = read_skill_archive(io.BytesIO(archive), source_path="s", strip_root=True)

    assert [f.path for f in select_license_files(contents)] == ["LICENSE.txt"]


@pytest.mark.parametrize("kind", ["sym", "hard", "fifo"])
def test_rejects_non_regular_entries_in_the_skill(kind: str) -> None:
    archive = _tar([("SKILL.md", SKILL_MD, "reg"), ("bad", None, kind)])

    with pytest.raises(SkillArchiveError) as exc:
        read_skill_archive(io.BytesIO(archive))
    assert exc.value.code == "unsupported_entry"


@pytest.mark.parametrize("name", ["../escape.md", "/abs.md", "a\\b.md"])
def test_rejects_unsafe_paths(name: str) -> None:
    archive = _tar([("SKILL.md", SKILL_MD, "reg"), (name, b"x", "reg")])

    with pytest.raises(SkillArchiveError) as exc:
        read_skill_archive(io.BytesIO(archive))
    assert exc.value.code == "unsafe_path"


def test_odd_names_elsewhere_in_the_repo_do_not_block_a_skill() -> None:
    archive = _tar(
        [
            ("repo-abc/skills/demo/SKILL.md", SKILL_MD, "reg"),
            ("repo-abc/docs/a\\b.md", b"x", "reg"),
            ("repo-abc/../escape.md", b"x", "reg"),
        ]
    )
    contents = read_skill_archive(io.BytesIO(archive), source_path="skills/demo", strip_root=True)
    assert [f.path for f in contents.files] == ["SKILL.md"]

    inside = _tar([("repo-abc/skills/demo/SKILL.md", SKILL_MD, "reg"), ("repo-abc/skills/demo/a\\b.md", b"x", "reg")])
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_archive(io.BytesIO(inside), source_path="skills/demo", strip_root=True)
    assert exc.value.code == "unsafe_path"


def test_rejects_case_insensitive_collisions() -> None:
    archive = _tar([("SKILL.md", SKILL_MD, "reg"), ("Notes.md", b"a", "reg"), ("notes.md", b"b", "reg")])

    with pytest.raises(SkillArchiveError) as exc:
        read_skill_archive(io.BytesIO(archive))
    assert exc.value.code == "path_collision"


def test_requires_skill_md() -> None:
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_archive(io.BytesIO(_tar([("readme.md", b"x", "reg")])))
    assert exc.value.code == "missing_skill_md"


@pytest.mark.parametrize(
    ("limits", "entries", "code"),
    [
        (SkillArchiveLimits(max_file_bytes=4), [("SKILL.md", SKILL_MD, "reg")], "file_too_large"),
        (
            SkillArchiveLimits(max_files=1),
            [("SKILL.md", SKILL_MD, "reg"), ("a.md", b"a", "reg")],
            "too_many_files",
        ),
        (
            SkillArchiveLimits(max_depth=2),
            [("SKILL.md", SKILL_MD, "reg"), ("a/b/c.md", b"a", "reg")],
            "too_deep",
        ),
        (
            SkillArchiveLimits(max_total_uncompressed_bytes=10),
            [("SKILL.md", SKILL_MD, "reg")],
            "archive_too_large",
        ),
    ],
)
def test_enforces_limits(limits: SkillArchiveLimits, entries, code: str) -> None:
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_archive(io.BytesIO(_tar(entries)), limits=limits)
    assert exc.value.code == code


def test_rejects_garbage_bytes() -> None:
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_archive(io.BytesIO(b"not a tar at all"))
    assert exc.value.code == "invalid_archive"


@pytest.mark.parametrize("name", ["CON", "aux.md", "nul.txt", "a:b.md", "notes.", "trailing "])
def test_rejects_names_windows_cannot_store_faithfully(name: str) -> None:
    data = _tar([("SKILL.md", SKILL_MD, "reg"), (name, b"x", "reg")])
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_archive(io.BytesIO(data))
    assert exc.value.code == "unsafe_path"


def test_a_repo_named_like_a_device_is_still_readable() -> None:
    # GitHub wraps the archive in "<repo>-<sha>/"; that folder is never written.
    data = _tar([("aux.nvim-abc123/skills/pdf/SKILL.md", SKILL_MD, "reg")])
    contents = read_skill_archive(io.BytesIO(data), source_path="skills/pdf", strip_root=True)
    assert [f.path for f in contents.files] == ["SKILL.md"]
    assert find_skill_folders(io.BytesIO(data), strip_root=True) == ["skills/pdf"]


def test_extract_writes_files_with_modes(tmp_path) -> None:
    extract_to_directory(VECTOR_FILES, tmp_path)

    assert (tmp_path / "SKILL.md").read_bytes() == SKILL_MD
    assert (tmp_path / "scripts" / "run.py").stat().st_mode & 0o111


def test_extract_refuses_paths_outside_the_destination(tmp_path) -> None:
    with pytest.raises(SkillArchiveError) as exc:
        extract_to_directory([SkillFile("../escape.md", b"x")], tmp_path / "skill")
    assert exc.value.code == "unsafe_path"


def test_find_skill_folders_lists_every_skill_under_base_path() -> None:
    archive = _tar(
        [
            ("repo/README.md", b"r", "reg"),
            ("repo/SKILL.md", SKILL_MD, "reg"),
            ("repo/skills/pdf/SKILL.md", SKILL_MD, "reg"),
            ("repo/skills/xlsx/SKILL.md", SKILL_MD, "reg"),
            ("repo/skills/xlsx/ref/SKILL.md", SKILL_MD, "reg"),
            ("repo/other/tool/SKILL.md", SKILL_MD, "reg"),
            ("repo/skills/.git/SKILL.md", SKILL_MD, "reg"),
        ]
    )
    from cairnly_sdk.skills import find_skill_folders

    # The repository root is itself a skill, so everything below belongs to it.
    assert find_skill_folders(io.BytesIO(archive), strip_root=True) == [""]
    # Nested SKILL.md files (skills/xlsx/ref) belong to their parent skill.
    assert find_skill_folders(io.BytesIO(archive), strip_root=True, base_path="skills") == [
        "skills/pdf",
        "skills/xlsx",
    ]


def test_skill_folders_in_a_path_listing_match_the_archive_rules() -> None:
    paths = [
        "README.md",
        "skills/pdf/SKILL.md",
        "skills/xlsx/SKILL.md",
        "skills/xlsx/ref/SKILL.md",
        "other/tool/SKILL.md",
        "skills/.git/SKILL.md",
        "a/b/c/d/e/f/g/SKILL.md",
    ]
    assert skill_folders_in(paths, base_path="skills") == ["skills/pdf", "skills/xlsx"]
    assert skill_folders_in(paths) == ["other/tool", "skills/pdf", "skills/xlsx"]
    assert skill_folders_in([*paths, "SKILL.md"]) == [""]


def test_find_skill_folders_enforces_scan_limits() -> None:
    entries = [(f"repo/f{i}.md", b"x", "reg") for i in range(5)] + [("repo/skills/a/SKILL.md", SKILL_MD, "reg")]
    archive = _tar(entries)

    with pytest.raises(SkillArchiveError) as exc:
        find_skill_folders(io.BytesIO(archive), strip_root=True, limits=SkillArchiveLimits(max_scan_entries=3))
    assert exc.value.code == "too_many_files"
    with pytest.raises(SkillArchiveError) as exc:
        find_skill_folders(io.BytesIO(archive), strip_root=True, limits=SkillArchiveLimits(max_total_uncompressed_bytes=4))
    assert exc.value.code == "archive_too_large"
    assert find_skill_folders(io.BytesIO(archive), strip_root=True) == ["skills/a"]


def test_read_skill_archives_matches_one_folder_at_a_time_in_one_pass() -> None:
    data = _tar(
        [
            ("repo-abc/LICENSE", b"MIT", "reg"),
            ("repo-abc/skills/a/SKILL.md", SKILL_MD, "reg"),
            ("repo-abc/skills/a/run.sh", b"echo", "exec"),
            ("repo-abc/skills/b/SKILL.md", SKILL_MD, "reg"),
            ("repo-abc/skills/b/notes.md", b"n", "reg"),
            ("repo-abc/skills/bad/SKILL.md", SKILL_MD, "reg"),
            ("repo-abc/skills/bad/link", None, "sym"),
            ("repo-abc/skills/empty/README.md", b"no skill", "reg"),
            ("repo-abc/other/x.txt", b"x", "reg"),
        ]
    )
    folders = ["skills/a", "skills/b", "skills/bad", "skills/empty"]
    together = read_skill_archives(io.BytesIO(data), source_paths=folders, strip_root=True, compressed_size=len(data))

    for folder in folders:
        try:
            alone = read_skill_archive(io.BytesIO(data), source_path=folder, strip_root=True, compressed_size=len(data))
        except SkillArchiveError as exc:
            # The same refusal, reported for that folder only.
            assert isinstance(together[folder], SkillArchiveError)
            assert together[folder].code == exc.code
        else:
            assert together[folder] == alone

    assert together["skills/bad"].code == "unsupported_entry"
    assert together["skills/empty"].code == "missing_skill_md"
    # Good folders aren't affected by a bad one, and share the root license.
    assert [f.path for f in together["skills/a"].files] == ["SKILL.md", "run.sh"]
    assert together["skills/a"].files[1].executable is True
    assert [f.path for f in together["skills/b"].root_license_files] == ["LICENSE"]


def test_read_skill_archives_still_raises_for_the_archive_as_a_whole() -> None:
    data = _tar([("repo-abc/skills/a/SKILL.md", b"x" * 2048, "reg")])
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_archives(
            io.BytesIO(data),
            source_paths=["skills/a"],
            strip_root=True,
            limits=SkillArchiveLimits(max_total_uncompressed_bytes=1024),
        )
    assert exc.value.code == "archive_too_large"


# -- uploaded zips ------------------------------------------------------------


def _zip(entries: dict[str, bytes], *, modes: dict[str, int] | None = None) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in entries.items():
            info = zipfile.ZipInfo(name)
            info.external_attr = (modes or {}).get(name, 0o100644) << 16
            archive.writestr(info, data)
    return out.getvalue()


def _tar_of(files: dict[str, bytes], *, executable: frozenset[str] = frozenset()) -> bytes:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as tar:
        for name, data in files.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            info.mode = 0o755 if name in executable else 0o644
            tar.addfile(info, io.BytesIO(data))
    return out.getvalue()


def test_a_zip_reads_like_the_same_files_in_a_tar() -> None:
    files = {"SKILL.md": SKILL_MD, "scripts/run.sh": b"echo hi\n", "LICENSE": b"MIT"}
    data = _zip({f"demo/{k}": v for k, v in files.items()}, modes={"demo/scripts/run.sh": 0o100755})

    folder, contents = read_skill_zip(io.BytesIO(data), compressed_size=len(data))

    tar = read_skill_archive(io.BytesIO(_tar_of(files, executable=frozenset({"scripts/run.sh"}))))
    assert folder == "demo"
    assert content_digest(contents.files) == content_digest(tar.files)
    assert license_digest(select_license_files(contents)) == license_digest(select_license_files(tar))
    assert [f.path for f in contents.files if f.executable] == ["scripts/run.sh"]


def test_a_zip_may_hold_the_skill_at_its_root_and_finder_junk_is_dropped() -> None:
    data = _zip(
        {
            "SKILL.md": SKILL_MD,
            "notes.md": b"n",
            ".DS_Store": b"junk",
            "__MACOSX/._SKILL.md": b"junk",
            "sub/SKILL.md": b"an example inside the skill",
        }
    )
    folder, contents = read_skill_zip(io.BytesIO(data))
    assert folder == ""
    assert [f.path for f in contents.files] == ["SKILL.md", "notes.md", "sub/SKILL.md"]


def test_a_license_next_to_the_folder_counts_as_the_root_license() -> None:
    data = _zip({"LICENSE": b"MIT", "demo/SKILL.md": SKILL_MD, "README.md": b"outside"})
    folder, contents = read_skill_zip(io.BytesIO(data))
    assert folder == "demo" and [f.path for f in contents.files] == ["SKILL.md"]
    assert [f.path for f in select_license_files(contents)] == ["LICENSE"]


@pytest.mark.parametrize(
    ("entries", "code"),
    [
        ({"demo/README.md": b"x"}, "missing_skill_md"),
        ({"a/b/SKILL.md": SKILL_MD}, "missing_skill_md"),
        ({"a/SKILL.md": SKILL_MD, "b/SKILL.md": SKILL_MD}, "invalid_archive"),
        ({"demo/SKILL.md": SKILL_MD, "demo/../evil": b"x"}, "unsafe_path"),
        ({"demo/SKILL.md": SKILL_MD, "demo/A.md": b"x", "demo/a.md": b"y"}, "path_collision"),
        ({"demo/SKILL.md": SKILL_MD, "demo/aux.md": b"x"}, "unsafe_path"),
    ],
)
def test_zip_problems_have_the_archive_codes(entries, code: str) -> None:
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_zip(io.BytesIO(_zip(entries)))
    assert exc.value.code == code


def test_a_symlink_in_a_zip_is_refused() -> None:
    data = _zip({"demo/SKILL.md": SKILL_MD, "demo/link": b"/etc/passwd"}, modes={"demo/link": 0o120777})
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_zip(io.BytesIO(data))
    assert exc.value.code == "unsupported_entry"


def test_zip_limits_apply_before_reading() -> None:
    data = _zip({"demo/SKILL.md": SKILL_MD, "demo/big.md": b"x" * 2048})
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_zip(io.BytesIO(data), limits=SkillArchiveLimits(max_file_bytes=1024))
    assert exc.value.code == "file_too_large"
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_zip(io.BytesIO(data), limits=SkillArchiveLimits(max_total_uncompressed_bytes=1024))
    assert exc.value.code == "archive_too_large"


def test_garbage_is_not_a_zip() -> None:
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_zip(io.BytesIO(b"not a zip"))
    assert exc.value.code == "invalid_archive"


def test_root_license_files_in_a_zip_are_capped_before_reading() -> None:
    """The reviewer's repro: fifty 5 MB zero-filled LICENSE files plus random
    padding compress to a few MB; refused on declared sizes, without reading them."""
    import os
    import time
    import tracemalloc

    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("demo/SKILL.md", SKILL_MD)
        archive.writestr("demo/pad.bin", os.urandom(2 * 1024 * 1024))
        for index in range(50):
            archive.writestr(f"LICENSE-{index}", b"\0" * (5 * 1024 * 1024))
    data = out.getvalue()
    assert len(data) < 4 * 1024 * 1024

    tracemalloc.start()
    started = time.monotonic()
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_zip(io.BytesIO(data), compressed_size=len(data))
    elapsed = time.monotonic() - started
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    assert exc.value.code in ("file_too_large", "too_many_files", "skill_too_large")
    assert elapsed < 2 and peak < 16 * 1024 * 1024


@pytest.mark.parametrize(
    ("licenses", "code"),
    [
        ({f"LICENSE-{i}": b"MIT" for i in range(11)}, "too_many_files"),
        ({"LICENSE": b"x" * 600_000, "NOTICE": b"y" * 600_000}, "file_too_large"),
        ({"LICENSE": b"MIT", "license": b"MIT"}, "path_collision"),
    ],
)
def test_root_license_limits_in_a_zip(licenses: dict[str, bytes], code: str) -> None:
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_zip(io.BytesIO(_zip({**licenses, "demo/SKILL.md": SKILL_MD})))
    assert exc.value.code == code


def test_root_licenses_count_toward_the_skill_size() -> None:
    data = _zip({"LICENSE": b"x" * 600, "demo/SKILL.md": SKILL_MD, "demo/a.md": b"y" * 500})
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_zip(io.BytesIO(data), limits=SkillArchiveLimits(max_skill_bytes=1000))
    assert exc.value.code == "skill_too_large"


def test_a_windows_powershell_zip_with_backslashes_reads_as_its_folders() -> None:
    # Compress-Archive on Windows PowerShell 5.1 stores "demo\\scripts\\run.py".
    data = _zip({"demo\\SKILL.md": SKILL_MD, "demo\\scripts\\run.py": b"print(1)\n"})

    folder, contents = read_skill_zip(io.BytesIO(data))

    assert folder == "demo"
    assert [item.path for item in contents.files] == ["SKILL.md", "scripts/run.py"]
    assert contents.files[1].data == b"print(1)\n"


@pytest.mark.parametrize("name", ["demo\\..\\..\\evil.py", "\\demo\\x.py", "demo\\C:\\x.py"])
def test_backslash_paths_are_checked_after_normalising(name: str) -> None:
    data = _zip({"demo\\SKILL.md": SKILL_MD, name: b"x"})
    with pytest.raises(SkillArchiveError) as exc:
        read_skill_zip(io.BytesIO(data))
    assert exc.value.code == "unsafe_path"
