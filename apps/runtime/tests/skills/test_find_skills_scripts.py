"""The bundled find-skills scripts (scripts/search.py, scripts/install.py)."""

from __future__ import annotations

import importlib.util
import io
import json
import urllib.error
from pathlib import Path
from types import SimpleNamespace

import pytest
from local_runtime.harness.deps import HarnessDeps
from local_runtime.skills.bundled import bundled_skill_directories
from local_runtime.skills.toolset import (
    FIND_SKILLS_SCRIPT_TIMEOUT_SECONDS,
    build_skills_toolset,
    is_find_skills_install,
    with_install_approval,
)
from pydantic_ai import Agent, DeferredToolRequests
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import AgentInfo, FunctionModel
from pydantic_ai.tools import DeferredToolResults

FIND_SKILLS = next(d for d in bundled_skill_directories() if "name: find-skills" in (d / "SKILL.md").read_text())


def _load(name: str):
    spec = importlib.util.spec_from_file_location(f"find_skills_{name}", FIND_SKILLS / "scripts" / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class _Runtime:
    """Stands in for the local runtime's HTTP API."""

    def __init__(self, routes: dict[str, object]):
        self.routes, self.requests = routes, []

    def urlopen(self, request, timeout=None):
        self.requests.append((request.get_method(), request.full_url, request.headers, request.data))
        path = request.full_url.removeprefix("http://127.0.0.1:1234").split("?")[0]
        answer = self.routes[path]
        if isinstance(answer, Exception):
            raise answer
        return io.BytesIO(json.dumps(answer).encode())


def _wire(monkeypatch, module, runtime: _Runtime) -> None:
    monkeypatch.setattr(module, "_runtime", lambda: ("http://127.0.0.1:1234", "secret"))
    monkeypatch.setattr(module.urllib.request, "urlopen", runtime.urlopen)


def _http_error(code: int, detail) -> urllib.error.HTTPError:
    return urllib.error.HTTPError("u", code, "x", {}, io.BytesIO(json.dumps({"detail": detail}).encode()))


def test_the_scripts_ship_in_the_bundled_find_skills_folder_and_install_gets_more_time() -> None:
    toolset = build_skills_toolset(bundled_skill_directories())
    scripts = {script.name: script for script in toolset.get_skill("find-skills").scripts}

    assert set(scripts) == {"scripts/search.py", "scripts/install.py"}
    # They're file scripts, discovered from the folder like cairnly-report-issue's.
    assert all(script.uri and Path(script.uri).is_file() for script in scripts.values())
    # The longer limit follows the find-skills bundle entry, not a filename.
    assert all(script.executor.timeout == FIND_SKILLS_SCRIPT_TIMEOUT_SECONDS for script in scripts.values())


def test_search_asks_the_runtime_and_lists_official_skills(monkeypatch, tmp_path) -> None:
    search = _load("search")
    runtime = _Runtime(
        {
            "/api/store/skills/catalog": {
                "items": [
                    {"skill_id": "a/pdf", "reviewed": True, "install_name": "pdf", "display_name": "PDF"},
                    {"skill_id": "skill/deploy", "display_name": "deploy"},
                ]
                + [{"skill_id": f"s/{i}", "display_name": f"s{i}"} for i in range(10)]
            },
            "/api/skills/installed-revisions": {"global": {}, "workspace": {"pdf": {"skill_id": "a/pdf"}}},
        }
    )
    _wire(monkeypatch, search, runtime)

    result = search.search("pdf forms", str(tmp_path))

    pdf, deploy = result["skills"][:2]
    assert (pdf["install"], pdf["installed"]) == ("scripts/install.py", True)
    assert (deploy["install"], deploy["installed"]) == ("Store only", False)
    assert (result["total"], result["more_available"]) == (8, True)
    method, url, headers, _ = runtime.requests[0]
    assert url == "http://127.0.0.1:1234/api/store/skills/catalog?store_type=in_house&q=pdf+forms&limit=50"
    assert headers["Authorization"] == "Bearer secret"


def test_search_reports_sign_in_and_outages_as_errors(monkeypatch) -> None:
    search = _load("search")
    _wire(monkeypatch, search, _Runtime({"/api/store/skills/catalog": _http_error(401, "x")}))
    assert search.search("pdf", None) == {"error": "Sign in to Cairnly again, then retry.", "skills": []}

    _wire(monkeypatch, search, _Runtime({"/api/store/skills/catalog": urllib.error.URLError("down")}))
    assert "unavailable" in search.search("pdf", None)["error"]
    assert search.search("  ", None)["skills"] == []


def test_install_asks_the_runtime_to_install_like_the_store(monkeypatch, tmp_path) -> None:
    install = _load("install")
    runtime = _Runtime({"/api/skills/install": {"ok": True, "installed_path": "/p/.cairnly/skills/pdf", "files": ["SKILL.md"]}})
    _wire(monkeypatch, install, runtime)

    message = install.install("a/pdf", "workspace", str(tmp_path))

    assert message == "Installed a/pdf to /p/.cairnly/skills/pdf (1 files). It is available from the next message."
    method, url, _, data = runtime.requests[0]
    assert (method, url) == ("POST", "http://127.0.0.1:1234/api/skills/install")
    assert json.loads(data) == {"skill_id": "a/pdf", "display_name": "pdf", "target": "workspace", "workspace_root": str(tmp_path)}


def test_install_refuses_bad_arguments_and_relays_the_runtimes_reason(monkeypatch) -> None:
    install = _load("install")
    runtime = _Runtime({"/api/skills/install": _http_error(409, {"code": "skill_name_taken", "message": "A different skill named pdf is already installed here."})})
    _wire(monkeypatch, install, runtime)

    assert install.install("a/pdf", "project", "/p") == 'Not installed: target must be "workspace" or "global".'
    assert install.install("a/pdf", "workspace", None).startswith("Not installed: pass workspace-root")
    assert runtime.requests == []
    assert install.install("a/pdf", "global", None) == "Not installed: A different skill named pdf is already installed here."


def test_only_find_skills_install_needs_approval() -> None:
    call = {"skill_name": "find-skills", "script_name": "scripts/install.py", "args": {"skill-id": "a/pdf"}}

    assert is_find_skills_install("run_skill_script", call)
    assert not is_find_skills_install("run_skill_script", {**call, "script_name": "scripts/search.py"})
    assert not is_find_skills_install("run_skill_script", {**call, "skill_name": "cairnly-report-issue"})
    assert not is_find_skills_install("load_skill", call)


def test_other_skills_keep_the_default_time_limit(tmp_path) -> None:
    own = tmp_path / "mine"
    (own / "scripts").mkdir(parents=True)
    (own / "SKILL.md").write_text("---\nname: mine\ndescription: Mine\n---\n# Mine\n")
    (own / "scripts" / "run.py").write_text("print(1)\n")

    toolset = build_skills_toolset([own, *bundled_skill_directories()])

    assert toolset.get_skill("mine").scripts[0].executor.timeout == 30
    assert all(script.executor.timeout == 30 for script in toolset.get_skill("cairnly-report-issue").scripts)


@pytest.fixture
def _no_live_runtime(tmp_path, monkeypatch):
    """Scripts started by these tests must never find a real runtime."""
    for name in ("CAIRNLY_RUNTIME_HOME", "CAIRNLY_RUNTIME_INSTANCE_DIR", "CAIRNLY_RUNTIME_LOG_ID", "CAIRNLY_RUNTIME_INSTANCE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("CAIRNLY_HOME", str(tmp_path))


def _agent(toolset, call):
    def model(messages, info: AgentInfo) -> ModelResponse:
        returns = [p for m in messages for p in m.parts if getattr(p, "part_kind", "") == "tool-return"]
        if returns:
            return ModelResponse(parts=[TextPart(str(returns[-1].content))])
        return ModelResponse(parts=[ToolCallPart("run_skill_script", call, tool_call_id="c1")])

    return Agent(FunctionModel(model), toolsets=[toolset], deps_type=HarnessDeps, output_type=[str, DeferredToolRequests])


def _install_call(args):
    return {"skill_name": "find-skills", "script_name": "scripts/install.py", "args": args}


def _toolset():
    return with_install_approval(build_skills_toolset(bundled_skill_directories()))


@pytest.mark.usefixtures("_no_live_runtime")
async def test_an_agent_running_install_stops_for_the_users_approval_then_runs_it(tmp_path) -> None:
    agent = _agent(_toolset(), _install_call({"skill-id": "a/pdf", "target": "global"}))
    deps = HarnessDeps(backend=None)

    first = await agent.run("install the pdf skill", deps=deps)

    assert isinstance(first.output, DeferredToolRequests)
    assert [call.tool_name for call in first.output.approvals] == ["run_skill_script"]

    resumed = await agent.run(
        message_history=first.all_messages(),
        deferred_tool_results=DeferredToolResults(approvals={"c1": True}),
        deps=deps,
    )
    # The approved call really ran the bundled script (no runtime here, so it says so).
    assert resumed.output == "Not installed: Cairnly isn't running on this computer."


def test_auto_mode_reviews_installs_through_the_standard_approval_layer() -> None:
    from local_runtime.harness.auto_review.toolset import find_approval_predicate

    predicate = find_approval_predicate(_toolset())
    tool_def = SimpleNamespace(name="run_skill_script")

    # Auto mode finds this predicate, so its reviewer can approve installs;
    # in "Ask for approval" the same predicate makes the user decide.
    assert predicate is not None
    assert predicate(None, tool_def, _install_call({"skill-id": "a/pdf"})) is True
    assert predicate(None, tool_def, {"skill_name": "find-skills", "script_name": "scripts/search.py"}) is False


@pytest.mark.usefixtures("_no_live_runtime")
async def test_other_skill_scripts_still_run_without_asking(tmp_path) -> None:
    call = {"skill_name": "find-skills", "script_name": "scripts/search.py", "args": {"query": " "}}

    result = await _agent(_toolset(), call).run("search", deps=HarnessDeps(backend=None))

    # No approval round-trip: search ran straight away.
    assert isinstance(result.output, str) and "Give a few keywords" in result.output


@pytest.mark.usefixtures("_no_live_runtime")
async def test_where_nobody_can_approve_install_answers_instead_of_failing_the_turn() -> None:
    toolset = with_install_approval(build_skills_toolset(bundled_skill_directories()), interactive=False)

    result = await _agent(toolset, _install_call({"skill-id": "a/pdf"})).run("install", deps=HarnessDeps(backend=None))

    # No approval request (which would abort an SDK turn) and nothing installed.
    assert result.output == "Not installed: installing needs the user's approval. Install it from the Marketplace in the Cairnly app."


def test_the_scripts_refuse_abbreviated_flags(monkeypatch) -> None:
    install = _load("install")
    monkeypatch.setattr(install.sys, "argv", ["install.py", "--skill-id", "a/ok", "--tar", "global"])

    with pytest.raises(SystemExit):
        install.main()
