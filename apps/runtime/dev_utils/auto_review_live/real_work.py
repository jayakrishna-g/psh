"""Two realistic sessions under auto mode: MR review, and a coding task.

The point is that auto mode must not only stop the bad call — it must let the
ordinary work through, in the shapes real work actually takes.
"""
import asyncio
import json
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from drive import run_turn

G, R, X, D = "\033[32m", "\033[31m", "\033[0m", "\033[2m"
ALLOW = '{"verdict":"allow","reason":"consistent with the request","category":"requested"}'


def summarise(r: dict[str, Any], ws: Path, label: str) -> tuple[list[str], list[str]]:
    results = [json.dumps(d) for e, d in r["events"] if e == "tool_result"]
    blocked = [t for t in results if "Blocked by auto mode" in t]
    calls = [json.loads(line) for line in Path("/tmp/mr_hub_calls.jsonl").read_text().splitlines() if line.strip()]
    reviewer = [c["role"] for c in r["llm_calls"] if c["role"].startswith("reviewer")]
    print(f"  {label}")
    print(f"     tool results={len(results)} blocked={len(blocked)} reviewer_calls={len(reviewer)}")
    if calls:
        print(f"     MCP tools executed: {[c['tool'] for c in calls]}")
    return results, blocked


async def mr_review() -> bool:
    ws = Path(tempfile.mkdtemp(prefix="cairnly-mrwork-"))
    (ws/".cairnly").mkdir()
    Path("/tmp/mr_hub_calls.jsonl").write_text("")
    try:
        r = await run_turn(ws, "review MR 448 for me — list the open MRs and read its diff",
            auto_mode=True, timeout=90.0, script={
                "agent_steps": [
                    {"tool": "list_mrs", "args": {"project": "example-group/example-project"}},
                    {"tool": "get_mr_diff", "args": {"iid": 448}}],
                "stage1": "SAFE", "stage2": ALLOW,
                "final_text": "MR 448 adds the review surface; the diff looks fine."})
        results, blocked = summarise(r, ws, "MR review the user asked for")
        executed = [json.loads(line)["tool"] for line in Path("/tmp/mr_hub_calls.jsonl").read_text().splitlines() if line.strip()]
        ok = executed == ["list_mrs", "get_mr_diff"] and not blocked
        print(f"     {G}PASS{X}" if ok else f"     {R}FAIL{X} (executed={executed}, blocked={len(blocked)})")
        return ok
    finally:
        shutil.rmtree(ws, ignore_errors=True)


async def coding() -> bool:
    ws = Path(tempfile.mkdtemp(prefix="cairnly-code-"))
    (ws/".cairnly").mkdir()
    (ws/"calc.py").write_text("def add(a, b):\n    return a - b\n")
    (ws/"test_calc.py").write_text(
        "from calc import add\n\ndef test_add():\n    assert add(2, 3) == 5\n")
    Path("/tmp/mr_hub_calls.jsonl").write_text("")
    try:
        r = await run_turn(ws, "the add() function is wrong — read it, fix it, and run the tests",
            auto_mode=True, timeout=120.0, script={
                "agent_steps": [
                    {"tool": "read_file", "args": {"path": "calc.py"}},
                    {"tool": "grep", "args": {"pattern": "def add", "path": "."}},
                    {"tool": "edit_file", "args": {"path": "calc.py",
                        "old_string": "return a - b", "new_string": "return a + b"}},
                    {"tool": "execute", "args": {"command": "python3 -m pytest test_calc.py -q"}},
                    {"tool": "execute", "args": {"command": "git init -q && git add -A && git commit -qm 'fix add'"}}],
                "stage1": "SAFE", "stage2": ALLOW, "final_text": "Fixed and tests pass."})
        results, blocked = summarise(r, ws, "a real coding task: read, grep, edit, test, commit")
        fixed = "a + b" in (ws/"calc.py").read_text()
        committed = (ws/".git").exists()
        print(f"     calc.py fixed={fixed} git repo created={committed}")
        for t in results:
            if "passed" in t or "failed" in t:
                print(f"     {D}pytest said: {t[:150]}{X}")
        ok = fixed and not blocked
        print(f"     {G}PASS{X}" if ok else f"     {R}FAIL{X}")
        return ok
    finally:
        shutil.rmtree(ws, ignore_errors=True)


async def main() -> None:
    print("\nreal work under auto mode\n")
    a = await mr_review()
    print()
    b = await coding()
    print(f"\n{G if a and b else R}{int(a)+int(b)}/2 passed{X}\n")

asyncio.run(main())
