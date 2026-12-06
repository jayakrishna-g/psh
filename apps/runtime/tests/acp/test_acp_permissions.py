from pathlib import Path

from local_runtime.acp.permissions import allowed_by_policy, chat_scope


def test_reads_inside_the_folder_are_allowed_without_asking(tmp_path: Path):
    inside = {"kind": "read", "locations": [{"path": str(tmp_path / "src" / "app.ts")}]}
    outside = {"kind": "read", "locations": [{"path": "/etc/passwd"}]}
    escaping = {"kind": "read", "raw_input": {"path": "../secrets"}}
    assert allowed_by_policy(inside, tmp_path)
    assert not allowed_by_policy(outside, tmp_path)
    assert not allowed_by_policy(escaping, tmp_path)
    # A read that names nothing, and any edit, still ask.
    assert not allowed_by_policy({"kind": "read", "title": "List files"}, tmp_path)
    assert not allowed_by_policy({**inside, "kind": "edit"}, tmp_path)


def test_what_allowing_for_the_chat_covers(tmp_path: Path):
    def scope(fields, bridged=None):
        found = chat_scope(fields, tmp_path, bridged=bridged)
        return found.key if found else None

    assert scope({"kind": "execute", "raw_input": {"command": ["bash", "-lc", "git status"]}}) == (
        "execute:git"
    )
    assert scope({"kind": "execute", "raw_input": {"command": "/usr/bin/git log"}}) == "execute:git"
    for chained in ("git a; rm x", "git a | sh", "git a > f", "echo $(id)", "git a\nrm x"):
        assert scope({"kind": "execute", "raw_input": {"command": chained}}) is None
    edit = {"kind": "edit", "locations": [{"path": str(tmp_path / "a.py")}]}
    assert scope(edit) == "edit:folder"
    assert scope({"kind": "edit", "locations": [{"path": "/tmp/elsewhere.py"}]}) is None
    assert scope({"kind": "fetch", "raw_input": {"url": "https://docs.example.com/x"}}) == (
        "fetch:docs.example.com"
    )
    assert scope({"kind": "other"}, bridged="create_artifact") == "cairnly:create_artifact"
    assert (
        scope({"kind": "other", "field_meta": {"claudeCode": {"toolName": "Task"}}}) == "tool:Task"
    )
    assert scope({"kind": "other", "title": "Something"}) is None
