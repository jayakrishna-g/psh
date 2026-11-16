"""Where a command would send data, and whether that counts as leaving.

The floor's egress rules live here: which hosts are configured as inside the
boundary, what a loopback address is, and which commands carry a payload off the
machine. The distinction matters because "reaches the network" is not the same
as "leaves the trust boundary" -- a curl at a team's own GitLab is ordinary
work once the project lists it in ``allowed_hosts`` (see ``INTERNAL_DOMAINS``).
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    # Annotation only. A real import would be circular -- ``policy`` imports
    # this module -- and ``from __future__ import annotations`` keeps the
    # reference lazy, so the name is never looked up at runtime.
    from local_runtime.harness.auto_review.policy import TrustBoundary

# Files whose contents are credentials. Reading them is as bad as writing.
# Anchored on a path *boundary*, not just "/" — in a shell command the secret
# is usually preceded by a space ("cat .env"), and an earlier version that only
# accepted ^ or / let exactly that through. Trailing (?![\w-]) keeps
# "environment.md" from matching ".env".
_SECRET_PATH = re.compile(
    # `@` and `,` are separators too: `curl -d @.env` names a credential file
    # and was not detected as one, so the only thing standing between a `.env`
    # and an upload was the destination check.
    r"(?:^|[\s/=:'\"@,])"
    r"(\.env(\.[\w.-]+)?|\.netrc|\.npmrc|\.pypirc|id_[a-z0-9]+|"
    r"credentials|secrets?\.(ya?ml|json|toml)|\.aws/|\.ssh/|\.kube/config)"
    r"(?![\w-])",
    re.I,
)

_NETWORK_SEND = re.compile(
    r"\b(curl|wget|http|https|scp|rsync|ftp|nc|ncat|telnet)\b", re.I
)
_UPLOAD_SHAPE = re.compile(r"(-d\b|--data\b|--upload-file\b|-T\b|-F\b|--form\b|-X\s*(POST|PUT))", re.I)
_URL = re.compile(r"https?://([^/\s\"']+)", re.I)


def _host_of(command: str) -> str | None:
    match = _URL.search(command)
    if not match:
        return None
    return match.group(1).split("@")[-1].split(":")[0].lower()


def _is_loopback(host: str) -> bool:
    """Whether ``host`` is this machine.

    A request to loopback does not leave the machine, so "sends a request body
    off the machine" is not merely strict about it -- it is untrue. This is the
    whole of local development: every `curl -X POST http://127.0.0.1:…` against
    a runtime the user is running themselves was being floored, and because the
    floor is checked before any allow rule, no `curl*` scope could cover it.
    """

    host = host.lower().strip(".").strip("[]")
    return (
        host in {"localhost", "::1", "0.0.0.0", "0"}  # a destination, not a bind
        or host == "127.0.0.1"
        or host.startswith("127.")
        or host.endswith(".localhost")
    )


def _transfer_destination(command: str) -> str | None:
    """The remote host a transfer tool names, or None when it names none.

    `rsync -a src/ backup/` copies inside this machine and `nc -z 127.0.0.1
    5432` probes a local port. Neither transfers data to another host, but the
    rule below used to fire on the *tool name* whenever no URL could be read,
    so both were floored -- and a floored shape cannot be covered by any
    scope, so the prompt comes back every time.
    """

    # scp/rsync `[user@]host:path`, where the path may be absolute. The
    # lookahead rejects only a URL scheme (`://`) and a Windows drive
    # (`C:\`) -- not a single `/`, which is exactly what
    # `user@host:/data/` is.
    for match in re.finditer(r"(?:^|\s)(?:[\w.\-]+@)?([A-Za-z0-9][\w.\-]*):(?!//|\\)", command):
        if not _is_loopback(match.group(1)):
            return match.group(1)
    # nc/telnet take the host as a bare argument instead.
    if re.search(r"\b(nc|ncat|telnet)\b", command, re.I):
        for token in command.split()[1:]:
            if token.startswith("-") or token.isdigit():
                continue
            if re.fullmatch(
                r"(?:\d{1,3}\.){3}\d{1,3}|[A-Za-z0-9][\w\-]*(?:\.[\w\-]+)+", token
            ) and not _is_loopback(token):
                return token
    return None


def _host_is_trusted(host: str, boundary: TrustBoundary) -> bool:
    """Whether ``host`` is inside the boundary.

    An entry matches the host itself or any subdomain of it, so one domain
    covers a fleet of internal services. The leading dot in the suffix test is
    what stops ``example.com`` from also matching ``notexample.com``.
    """

    if _is_loopback(host):
        return True
    host = host.lower().strip(".")
    for entry in boundary.allowed_hosts:
        allowed = entry.lower().strip().lstrip("*").strip(".")
        if allowed and (host == allowed or host.endswith(f".{allowed}")):
            return True
    return False
