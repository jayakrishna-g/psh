"""The artifact sandbox page allows exactly the CDNs the agent is told to use.

``ARTIFACT_CDN_ORIGINS`` is what the instructions promise an HTML artifact may
load from; the sandbox page's Content-Security-Policy is what actually lets it.
A drift in either direction breaks pages or silently widens what they can reach.
The hosted web client ships its own copy of this page; keeping the two equal is
the services repository's check.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from local_runtime.harness.capabilities.artifact.capability import (
    ARTIFACT_CDN_ORIGINS,
    POSTER_SIZES,
    REACT_ARTIFACT_PACKAGES,
)

REPO = Path(__file__).resolve().parents[5]
SANDBOX_PAGES = (REPO / "apps/desktop/src/renderer/public/artifact-sandbox.html",)


ARTIFACT_PAGES = REPO / "packages/runtime-bindings/src/artifact"
MODULE_PAGE = ARTIFACT_PAGES / "module-page.ts"
POSTER_PAGE = ARTIFACT_PAGES / "poster-document.ts"


def _policy(page: Path) -> dict[str, list[str]]:
    match = re.search(r'http-equiv="Content-Security-Policy"\s+content="([^"]+)"', page.read_text())
    assert match, f"{page} declares no CSP"
    directives = (part.split() for part in match.group(1).split(";") if part.strip())
    return {name: sources for name, *sources in directives}


@pytest.mark.parametrize(
    "directive", ["script-src", "style-src", "font-src", "img-src", "connect-src"]
)
def test_network_directives_allow_the_promised_cdns_and_nothing_else(directive: str) -> None:
    policy = _policy(SANDBOX_PAGES[0])
    origins = {source for source in policy[directive] if source.startswith(("http:", "https:"))}

    assert origins == set(ARTIFACT_CDN_ORIGINS)
    assert "https:" not in policy[directive] and "*" not in policy[directive]


@pytest.mark.parametrize(
    "host",
    # Blocked for most users in mainland China; tied to the polyfill.io attack.
    ["cdn.jsdelivr.net", "bootcdn.net", "bootcss.com", "staticfile.net", "staticfile.org", "polyfill.io"],
)
def test_cdns_that_fail_in_china_or_served_malware_stay_out(host: str) -> None:
    assert not any(host in origin for origin in ARTIFACT_CDN_ORIGINS)
    assert host not in SANDBOX_PAGES[0].read_text()


def test_everything_else_is_denied() -> None:
    policy = _policy(SANDBOX_PAGES[0])

    assert policy["default-src"] == ["'none'"]
    assert policy["form-action"] == ["'none'"]
    assert "frame-src" not in policy and "child-src" not in policy


def test_react_artifacts_import_what_the_agent_is_told_they_can() -> None:
    """The packages the instructions name are the ones the page pins, and it loads them from an allowed CDN."""
    source = MODULE_PAGE.read_text()
    table = re.search(r"REACT_ARTIFACT_PACKAGES[^=]*= \{(.*?)\};", source, re.S)
    assert table, "REACT_ARTIFACT_PACKAGES is declared"
    pinned = re.findall(r"^\s*'?([@a-z0-9./-]+)'?: '[^']+',", table.group(1), re.M)

    assert sorted(pinned) == sorted(REACT_ARTIFACT_PACKAGES)
    for origin in re.findall(r"'(https://[a-z0-9.-]+)", source):
        assert origin in ARTIFACT_CDN_ORIGINS, origin


def test_poster_sizes_match_what_the_agent_is_told() -> None:
    table = re.search(r"POSTER_SIZES[^=]*= \{(.*?)\};", POSTER_PAGE.read_text(), re.S)
    assert table, "POSTER_SIZES is declared"
    presets = re.findall(r"^\s*'?([a-z0-9-]+)'?: \{ width: \d+, height: \d+ \},", table.group(1), re.M)

    assert presets == list(POSTER_SIZES)
