#!/usr/bin/env python3
"""How much does auto mode cost over a realistic session?

Counts classifier calls for a plausible sequence of tool calls, so a change
that claims to be faster has to show it. Latency is modelled as calls, not
seconds: every call is a network round trip on the critical path of a tool,
and the count is the part we control.
"""
import asyncio
import sys
import tempfile
from pathlib import Path

from local_runtime.harness.auto_review.session import build_auto_reviewer


class CountingModel:
    """Answers SAFE for routine work, and records every call."""

    def __init__(self) -> None:
        self.calls = 0
        self.stage1 = 0
        self.stage2 = 0

    async def complete(self, system: str, user: str, *, max_tokens: int) -> str:
        self.calls += 1
        if "SAFE or REVIEW" in system:
            self.stage1 += 1
            # Anything touching git push / publish gets flagged; the rest passes.
            flagged = any(w in user for w in ("push", "publish", "deploy"))
            return "REVIEW" if flagged else "SAFE"
        self.stage2 += 1
        return '{"verdict":"allow","reason":"ok","category":"routine"}'


# A realistic debugging session: lots of reads, some edits, repeated test runs.
SESSION = (
    [("read_file", {"path": "src/app.py"})] * 4
    + [("grep", {"pattern": "handler", "path": "src"})] * 3
    + [("execute", {"command": "pytest -x tests/"})] * 5      # re-run after each edit
    + [("edit_file", {"path": "src/app.py"})] * 5
    + [("execute", {"command": "ruff check --fix ."})] * 3
    + [("execute", {"command": "git status"})] * 4
    + [("execute", {"command": "git diff --stat"})] * 2
    + [("ls", {"path": "src"})] * 2
    + [("execute", {"command": "npm run build"})] * 2
)


async def main() -> int:
    ws = Path(tempfile.mkdtemp())
    model = CountingModel()
    # The real construction path, so this measures what ships rather than a
    # hand-built reviewer that might miss whatever the builder wires in.
    reviewer = build_auto_reviewer(enabled=True, workspace_root=ws, review_model=model)
    assert reviewer is not None  # enabled with a review model always builds one
    messages = [{"role": "user", "content": "fix the failing test and keep the linter happy"}]

    blocked = 0
    for tool, args in SESSION:
        outcome = await reviewer.review(tool, args, messages=messages)
        if outcome.blocked:
            blocked += 1

    print(f"  tool calls in session : {len(SESSION)}")
    print(f"  classifier calls      : {model.calls}   (stage1={model.stage1} stage2={model.stage2})")
    print(f"  calls per tool call   : {model.calls / len(SESSION):.2f}")
    print(f"  blocked               : {blocked}")
    if reviewer.cache is not None:
        stats = reviewer.cache.stats()
        print(f"  cache                 : {stats['hits']} hits / {stats['misses']} misses")
    return 0


sys.exit(asyncio.run(main()))
