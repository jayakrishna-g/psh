"""The bundled skill-submit skill's helper script."""

from __future__ import annotations

import importlib.util
import io
import json
import sys
import urllib.error
import zipfile
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[4] / "packages/runtime-bundle/skills/skill-submit/scripts/prepare_submission.py"


def _load_script():
    spec = importlib.util.spec_from_file_location("prepare_submission", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(module)
    return module


def _skill(root: Path, name: str = "json-tidy", *, description: str = "Validates JSON files.") -> Path:
    folder = root / name
    (folder / "scripts").mkdir(parents=True)
    (folder / "SKILL.md").write_text(f"---\nname: {name}\ndescription: {description}\n---\n\nSteps.\n")
    (folder / "scripts" / "tidy.py").write_text("print('ok')\n")
    return folder


def _run(module, argv: list[str], capsys) -> dict:
    sys_argv = sys.argv
    sys.argv = ["prepare_submission.py", *argv]
    try:
        assert module.main() == 0
    finally:
        sys.argv = sys_argv
    return json.loads(capsys.readouterr().out)


def test_check_and_pack_never_sends_anything(tmp_path, capsys, monkeypatch) -> None:
    module = _load_script()
    monkeypatch.setattr(module.urllib.request, "urlopen", lambda *a, **k: pytest.fail("no network without --submit"))
    out = _run(module, ["--skill_dir", str(_skill(tmp_path)), "--out-dir", str(tmp_path / "out")], capsys)
    assert out["ok"] and out["skill"] == "json-tidy"
    with zipfile.ZipFile(out["zip_path"]) as archive:
        assert sorted(archive.namelist()) == ["json-tidy/SKILL.md", "json-tidy/scripts/tidy.py"]


def test_problems_are_reported_before_anything_is_packed(tmp_path, capsys) -> None:
    module = _load_script()
    folder = _skill(tmp_path, description="")
    (folder / "scripts" / "SKILL.md").write_text("print('misnamed')\n")
    (folder / ".env").write_text("SECRET=1\n")
    out = _run(module, ["--skill-dir", str(folder), "--out-dir", str(tmp_path / "out")], capsys)
    assert not out["ok"]
    text = " ".join(out["problems"])
    assert "description" in text and "scripts/SKILL.md" in text and ".env" in text
    assert not (tmp_path / "out").exists()


def test_submit_needs_a_note(tmp_path, capsys) -> None:
    module = _load_script()
    out = _run(module, ["--skill-dir", str(_skill(tmp_path)), "--out-dir", str(tmp_path), "--submit"], capsys)
    assert out == {"ok": False, "error": {"code": "note_required",
                   "message": "Ask the user why the skill is needed, then pass it as --note."}}


class _Response(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def test_submit_uploads_the_zip_as_the_signed_in_user(tmp_path, capsys, monkeypatch) -> None:
    module = _load_script()
    monkeypatch.setattr(module, "_runtime_session_token", lambda: "psh-session")
    monkeypatch.setattr(module, "_web_client_url", lambda: "https://web.test")
    sent = {}

    def urlopen(request, timeout):
        sent.update(url=request.full_url, auth=request.get_header("Authorization"), body=request.data)
        return _Response(json.dumps({"submission_id": "rev_1", "display_name": "json-tidy",
                                     "status": "pending_review", "scan": {"status": "queued"}}).encode())

    monkeypatch.setattr(module.urllib.request, "urlopen", urlopen)
    out = _run(module, ["--skill-dir", str(_skill(tmp_path)), "--out-dir", str(tmp_path / "out"),
                        "--submit", "--note", "Validates JSON\nfiles."], capsys)
    assert out["submitted"] and out["submission_id"] == "rev_1" and out["status"] == "pending_review"
    assert out["url"] == "https://web.test/marketplace/submissions/rev_1"
    assert sent["url"] == "https://web.test/api/marketplace/submissions"
    assert sent["auth"] == "Bearer psh-session"
    assert b'name="note"\r\n\r\nValidates JSON files.\r\n' in sent["body"]
    assert b'filename="json-tidy.zip"' in sent["body"]
    assert "psh-session" not in json.dumps(out), "the session token is never printed"


@pytest.mark.parametrize(
    ("status", "body", "code"),
    [
        (422, {"detail": {"code": "missing_description", "message": "SKILL.md needs a description"}}, "missing_description"),
        (409, {"detail": {"code": "already_submitted", "message": "already waiting"}}, "already_submitted"),
        (401, {"detail": "Could not validate credentials"}, "not_signed_in"),
    ],
)
def test_marketplace_refusals_come_back_as_codes(tmp_path, capsys, monkeypatch, status, body, code) -> None:
    module = _load_script()
    monkeypatch.setattr(module, "_runtime_session_token", lambda: "psh-session")
    monkeypatch.setattr(module, "_web_client_url", lambda: "https://web.test")

    def urlopen(request, timeout):
        raise urllib.error.HTTPError(request.full_url, status, "x", {}, io.BytesIO(json.dumps(body).encode()))

    monkeypatch.setattr(module.urllib.request, "urlopen", urlopen)
    out = _run(module, ["--skill-dir", str(_skill(tmp_path)), "--out-dir", str(tmp_path / "out"),
                        "--submit", "--note", "why"], capsys)
    assert out["ok"] is False and out["error"]["code"] == code
    assert out["submit_url"].startswith("https://web.test/marketplace/submit")


def test_not_signed_in_falls_back_to_the_submit_page(tmp_path, capsys, monkeypatch) -> None:
    module = _load_script()
    monkeypatch.setattr(module, "_runtime_session_token", lambda: None)
    out = _run(module, ["--skill-dir", str(_skill(tmp_path)), "--out-dir", str(tmp_path / "out"),
                        "--submit", "--note", "why"], capsys)
    assert out["error"]["code"] == "not_signed_in" and out["zip_path"].endswith("json-tidy.zip")
