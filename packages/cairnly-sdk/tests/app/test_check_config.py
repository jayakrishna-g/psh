"""run_check_config exit codes."""

from __future__ import annotations

import pytest

from cairnly_sdk.app import maybe_check_config_and_exit, run_check_config


class _Settings:
    environment = "dev"


def test_run_check_config_ok(capsys: pytest.CaptureFixture[str]) -> None:
    rc = run_check_config(lambda: _Settings())
    assert rc == 0
    out = capsys.readouterr().out
    assert "config OK" in out
    assert "environment=dev" in out


def test_run_check_config_failure(capsys: pytest.CaptureFixture[str]) -> None:
    def loader() -> _Settings:
        raise ValueError("missing required field X")

    rc = run_check_config(loader)
    assert rc == 1
    err = capsys.readouterr().err
    assert "config validation failed" in err
    assert "missing required field X" in err


def test_maybe_check_config_exits_when_flag_present() -> None:
    with pytest.raises(SystemExit) as excinfo:
        maybe_check_config_and_exit(lambda: _Settings(), argv=["main.py", "--check-config"])
    assert excinfo.value.code == 0


def test_maybe_check_config_does_nothing_without_flag() -> None:
    # Returns None (does not raise SystemExit) when flag absent.
    maybe_check_config_and_exit(lambda: _Settings(), argv=["main.py"])
