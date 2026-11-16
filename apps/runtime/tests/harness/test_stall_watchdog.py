"""Tests for the stall watchdog in ``SandboxedLocalBackend.async_execute``.

The watchdog suggests a possible input wait by checking two conditions:

1. **Output stagnation** — no new stdout/stderr for ``_STALL_THRESHOLD_S``
   seconds.
2. **Prompt pattern match** — the last ``_STALL_TAIL_BYTES`` of output
   matches a known interactive prompt regex (``(y/n)``, ``Password:``, etc.).

When both are true, the live output shows an advisory. It cannot prove that
input is required, so only the explicit deadline or cancellation kills work.

These tests use short thresholds via monkeypatching so they run in seconds,
not minutes.
"""

from __future__ import annotations

import asyncio
import os
import shlex
import sys
import time
from pathlib import Path

import pytest
from local_runtime.harness import backend as backend_mod
from local_runtime.harness.backend import SandboxedLocalBackend
from tests.runtime._deadlines import budget


@pytest.fixture
def fast_watchdog(monkeypatch: pytest.MonkeyPatch) -> None:
    """Patch the stall thresholds to sub-second values for fast tests."""
    monkeypatch.setattr(backend_mod, "_STALL_THRESHOLD_S", 0.5)
    monkeypatch.setattr(backend_mod, "_STALL_POLL_INTERVAL_S", 0.15)


@pytest.fixture
async def backend(tmp_path):
    backend = SandboxedLocalBackend(
        root_dir=str(tmp_path),
        allowed_directories=[str(tmp_path)],
    )
    yield backend
    shells = list(backend._bg.values())
    backend.kill_all_background()
    stops = [pending for shell in shells if (pending := shell.request_stop()) is not None]
    await asyncio.wait_for(asyncio.gather(*(
        pending if isinstance(pending, asyncio.Future) else asyncio.wrap_future(pending)
        for pending in stops
    ), *backend._background_cleanup_tasks), budget(10))
    await asyncio.sleep(0)  # deliver transport-close callbacks before the loop closes


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "prompt", ["Continue? (y/n)", "Password:", ">>> ", "CUSTOM> ", "\033[1mPassword\033[0m:"]
)
async def test_prompt_shaped_output_warns_without_killing_valid_work(
    backend: SandboxedLocalBackend,
    fast_watchdog: None,
    monkeypatch,
    prompt,
) -> None:
    events = []

    async def emit(payload):
        events.append(payload)

    monkeypatch.setattr(backend_mod, "_emit_execute_output", emit)
    monkeypatch.setattr(backend_mod, "_EXEC_OUTPUT_EMIT_INTERVAL_S", 0.01)
    result = await backend.async_execute(
        f"echo {shlex.quote(prompt)}; sleep .9; echo done", timeout=3
    )
    assert result.exit_code == 0
    assert result.output.endswith("done\n")
    assert "Warning:" not in result.output
    assert any("Warning: Possible interactive input" in event["output"] for event in events)
    assert "Warning:" not in events[-1]["output"]


@pytest.mark.asyncio
async def test_npm_lifecycle_banner_is_not_an_interactive_prompt(
    backend: SandboxedLocalBackend,
    fast_watchdog: None,
) -> None:
    """A normal npm lifecycle banner must not trigger an early stall kill."""
    result = await backend.async_execute("echo '> package@1.0.0 build' && sleep 0.8", timeout=3)

    assert result.exit_code == 0
    assert "interactive input" not in result.output
    assert "> package@1.0.0 build" in result.output


@pytest.mark.asyncio
async def test_prompt_words_in_normal_output_do_not_trigger_watchdog(
    backend: SandboxedLocalBackend,
    fast_watchdog: None,
) -> None:
    """Prompt-like words are harmless unless the current line is a prompt."""
    result = await backend.async_execute(
        "printf 'Documentation: Continue? means resume\\n'; sleep 0.8",
        timeout=3,
    )

    assert result.exit_code == 0
    assert "interactive input" not in result.output


@pytest.mark.asyncio
async def test_latest_interleaved_output_controls_prompt_detection(
    backend: SandboxedLocalBackend,
    fast_watchdog: None,
) -> None:
    """A stale stderr prompt must not override newer stdout progress."""
    result = await backend.async_execute(
        "printf 'Password:\\n' >&2; for i in 1 2 3; do echo progress$i; sleep 0.1; done; sleep 0.8",
        timeout=3,
    )

    assert result.exit_code == 0
    assert "interactive input" not in result.output
    assert "progress3" in result.output


@pytest.mark.asyncio
async def test_carriage_return_replaces_stale_prompt_line(
    backend: SandboxedLocalBackend,
    fast_watchdog: None,
) -> None:
    """A carriage-return rewrite replaces prompt text on the active line."""
    result = await backend.async_execute("printf 'Password:\\rready'; sleep 0.8", timeout=3)

    assert result.exit_code == 0
    assert "interactive input" not in result.output


@pytest.mark.asyncio
async def test_no_stall_when_command_exits_normally(
    backend: SandboxedLocalBackend,
    fast_watchdog: None,
) -> None:
    """A command that exits quickly should return normally despite the
    prompt pattern appearing in its output."""
    result = await backend.async_execute("echo '(y/n)' && echo done", timeout=10)

    assert result.exit_code == 0
    assert "interactive input" not in result.output
    assert "(y/n)" in result.output
    assert "done" in result.output


@pytest.mark.asyncio
async def test_no_stall_when_output_is_continuously_produced(
    backend: SandboxedLocalBackend,
    fast_watchdog: None,
) -> None:
    """A command that keeps producing output (even with a prompt pattern in
    it) should NOT trigger the watchdog — output is not stagnant."""
    # Print a prompt pattern, then keep producing output so the stagnation
    # timer never fires.
    result = await backend.async_execute(
        "echo '(y/n)' && for i in $(seq 1 20); do echo line$i; sleep 0.1; done",
        timeout=10,
    )

    assert result.exit_code == 0
    assert "interactive input" not in result.output
    assert "line20" in result.output


@pytest.mark.asyncio
async def test_no_stall_when_stagnant_but_no_prompt_pattern(
    backend: SandboxedLocalBackend,
    fast_watchdog: None,
) -> None:
    """A command that stalls without a prompt pattern should hit the regular
    timeout, not the stall watchdog."""
    result = await backend.async_execute("sleep 10", timeout=2)

    assert result.exit_code == 124
    assert "timed out" in result.output.lower()
    assert "interactive input" not in result.output


@pytest.mark.asyncio
async def test_stall_message_suggests_non_interactive_execution(
    backend: SandboxedLocalBackend,
    fast_watchdog: None,
) -> None:
    """The stall message should suggest an explicit non-interactive mode."""
    started = time.monotonic()
    result = await backend.async_execute("echo 'Overwrite? (y/n)' && sleep 30", timeout=1.2)

    assert result.exit_code == 124
    assert time.monotonic() - started >= 1.2
    assert "timed out" in result.output
    assert "non-interactive flags" in result.output
    assert "echo y |" not in result.output
    assert "Overwrite?" in result.output


@pytest.mark.asyncio
async def test_normal_command_returns_quickly(
    backend: SandboxedLocalBackend,
    fast_watchdog: None,
) -> None:
    """A simple echo should return immediately without watchdog interference."""
    result = await backend.async_execute("echo hello", timeout=10)

    assert result.exit_code == 0
    assert result.output.strip() == "hello"


@pytest.mark.asyncio
async def test_execute_combines_stdout_and_stderr_chronologically(
    backend: SandboxedLocalBackend,
) -> None:
    result = await backend.async_execute(
        "printf OUT1; sleep .03; printf ERR1 >&2; sleep .03; printf OUT2; "
        "sleep .03; printf ERR2 >&2",
        timeout=3,
    )

    assert result.exit_code == 0
    assert result.output == "OUT1ERR1OUT2ERR2"


@pytest.mark.asyncio
async def test_execute_truncation_retains_the_final_output(
    tmp_path: Path,
) -> None:
    output_dir = tmp_path / "scratchpad-work"
    output_dir.mkdir()
    backend = SandboxedLocalBackend(
        root_dir=str(tmp_path),
        allowed_directories=[str(tmp_path), str(output_dir)],
        execute_output_dir=output_dir,
    )
    expected = b"HEAD:" + b"x" * 120000 + b":TAIL"
    result = await backend.async_execute(
        f"\"{sys.executable}\" -c \"import os; os.write(1, b'HEAD:' + b'x' * 120000 + b':TAIL')\"",
        timeout=10,
    )

    assert result.exit_code == 0
    assert result.truncated is True
    assert result.output.startswith("HEAD:")
    assert ":TAIL" in result.output
    assert "bytes omitted" in result.output
    assert "Full output saved to:" in result.output
    assert len(result.output.encode()) <= backend_mod.INLINE_OUTPUT_BYTES
    saved_path = Path(result.output.rsplit("Full output saved to: ", 1)[1])
    assert saved_path.parent == output_dir
    assert saved_path.read_bytes() == expected


@pytest.mark.asyncio
async def test_failed_command_returns_exit_code(
    backend: SandboxedLocalBackend,
    fast_watchdog: None,
) -> None:
    """A command that exits with a non-zero code should return it."""
    result = await backend.async_execute("exit 42", timeout=10)

    assert result.exit_code == 42


@pytest.mark.skipif(os.name == "nt", reason="POSIX shell process-group regression")
@pytest.mark.asyncio
async def test_timeout_covers_inherited_output_pipes_after_shell_exit(
    backend: SandboxedLocalBackend,
) -> None:
    """A descendant holding stdout open cannot outlive the command deadline."""
    result = await asyncio.wait_for(
        backend.async_execute("sleep 30 &", timeout=0.5),
        timeout=2,
    )

    assert result.exit_code == 124
    assert "timed out" in result.output.lower()


@pytest.mark.skipif(os.name == "nt", reason="POSIX detached-session regression")
@pytest.mark.asyncio
async def test_timeout_cleanup_is_bounded_when_descendant_escapes_process_group(
    backend: SandboxedLocalBackend,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An escaped child holding a pipe cannot extend foreground cleanup."""
    monkeypatch.setattr("local_runtime.harness.managed_shell.CLEANUP_TIMEOUT_S", 0.2)
    python = shlex.quote(sys.executable)
    child = "import subprocess; subprocess.Popen(['sleep', '2'], start_new_session=True)"

    started = time.monotonic()
    result = await asyncio.wait_for(
        backend.async_execute(f"{python} -c {shlex.quote(child)}", timeout=0.2),
        timeout=1.2,
    )

    assert time.monotonic() - started < 1.2
    assert result.exit_code == 124
    assert "run_in_background" in result.output


@pytest.mark.asyncio
async def test_execute_accepts_timeout_at_foreground_limit(
    backend: SandboxedLocalBackend,
) -> None:
    result = await backend.async_execute("echo ok", timeout=60)

    assert result.exit_code == 0
    assert result.output.strip() == "ok"


@pytest.mark.asyncio
async def test_execute_rejects_timeout_above_foreground_limit(
    backend: SandboxedLocalBackend,
    tmp_path,
) -> None:
    """Work exceeding the foreground budget must use a background shell."""
    marker = tmp_path / "must-not-run"

    result = await backend.async_execute(f"touch {shlex.quote(str(marker))}", timeout=61, allow_background=True)

    assert result.exit_code != 0
    assert "60" in result.output
    assert "run_in_background" in result.output
    assert not marker.exists()


@pytest.mark.asyncio
async def test_background_shell_has_no_stall_watchdog(
    backend: SandboxedLocalBackend,
    fast_watchdog: None,
    tmp_path,
) -> None:
    """Prompt-like idle output does not stop a long-running background shell."""
    script = tmp_path / "idle_prompt.py"
    script.write_text("import time\nprint('Password:', flush=True)\ntime.sleep(30)\n")
    handle = backend.execute_background(f'"{sys.executable}" "{script}"')
    try:
        await asyncio.sleep(0.8)
        result = backend.read_background(handle.shell_id)

        assert result.running is True
        assert "Password:" in result.stdout
    finally:
        backend.kill_background(handle.shell_id)


@pytest.mark.asyncio
async def test_cancel_kills_process_tree_and_propagates(
    backend: SandboxedLocalBackend,
    tmp_path,
) -> None:
    """Cancelling ``async_execute`` kills the child tree and re-raises.

    Guards the cancellation teardown path: the drain task is the sole reader
    of the output pipes, and teardown is shielded rather than raced by a
    second reader — so the await must not hang and no orphan process may
    survive the kill.
    """
    # ``tail -f`` on an existing file blocks forever with a unique, greppable
    # argv (a bare ``sleep`` cannot carry a marker).
    marker = tmp_path / f"stall_watchdog_cancel_{os.getpid()}_{os.urandom(3).hex()}"
    marker.touch()

    task = asyncio.create_task(backend.async_execute(f"tail -f {marker.name}", timeout=60))
    await asyncio.sleep(0.4)  # Let the subprocess spawn and enter the poll loop.
    assert not task.done()

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        # If teardown raced the drain task on the pipes this await could hang;
        # the outer wait_for turns that hang into a failure.
        await asyncio.wait_for(asyncio.shield(task), timeout=5)

    # The process tree must actually be dead after the cancel.
    await asyncio.sleep(0.2)  # Let SIGKILL land.
    check = await asyncio.create_subprocess_exec(
        "pgrep",
        "-f",
        f"tail -f {marker.name}",
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL,
    )
    await check.wait()
    assert check.returncode != 0, "cancelled command's process tree is still alive"


def test_prompt_patterns_cover_common_prompts() -> None:
    """Verify the current-line classifier matches only complete prompts."""

    should_match = [
        "Continue? (y/n)",
        "[y/n]",
        "yes/no",
        "Password:",
        "sudo password for user:",
        "Enter password:",
        "Press any key to continue",
        "Press Enter to continue",
        "Continue?",
        "Overwrite?",
        ">>> ",
        "> ",
        "CUSTOM> ",
        "sqlite>",
    ]
    for text in should_match:
        assert backend_mod._matches_stall_prompt(text.encode()), (
            f"Expected the classifier to match {text!r}"
        )

    should_not_match = [
        "Building project...",
        "Running tests...",
        "> package@1.0.0 build",
        "100% complete",
        "Hello world",
        "no prompt here",
        "Documentation: Continue? means resume",
        "Password:\rready",
        "Password:\nprogress complete",
        "progress >",
    ]
    for text in should_not_match:
        assert not backend_mod._matches_stall_prompt(text.encode()), (
            f"Expected no classifier match for {text!r}"
        )
