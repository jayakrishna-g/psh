"""The same GitLab calls, made by running ``glab`` instead of speaking HTTP.

``gitlab_direct`` builds a REST request and sends it with ``httpx``. This builds
the same request and hands it to ``glab api``, which is the CLI's own REST
passthrough: one code path for every endpoint, so there is no per-endpoint
command table to keep in step as the MR surface grows.

Why do it at all, when ``httpx`` already works: ``.cairnly/Agents.md`` makes ``glab``
the project's GitLab interface ("``glab``, not ``gh``"), and an agent on this
machine can run it from a shell. Everything the MR surface can do through this
transport is therefore something an agent can do too, with the same auth and the
same instance, rather than through a surface only the desktop can reach.

Five things about ``glab`` had to be measured rather than assumed, and every one
of them was silent -- none shows up in the CLI's own output, and three of them
let every read succeed while the transport was still wrong:

- **It picks the instance from the current directory.** With no ``--hostname``,
  ``glab api`` reads the git remote of wherever it happens to be running and
  otherwise falls back to ``gitlab.com``. Run from a non-repo directory with an
  internal token it returned ``401`` from gitlab.com -- the token sent to the
  wrong host. ``--hostname`` is passed on every call for that reason; it is not
  optional, and it is the same wrong-instance bug ``gitlab_direct`` was written
  to remove.
- **It exits 0 on failure.** A 404 and a 401 both exit 0 with the error JSON on
  stdout, so the exit status says nothing. Reading it as success would have
  turned every GitLab error into a payload the caller parsed as data. The status
  comes from ``--include``'s response line instead.
- **It sends an ``--input`` body with no ``Content-Type``.** GitLab refuses all
  of them: ``415 The provided content-type '' is not supported.`` Every read
  agreed with the HTTP transport while every write -- note, discussion thread,
  merge -- failed this way, so the transport looked healthy right up to the
  first comment. ``--header`` carries the type explicitly.
- **``--hostname`` takes a bare host and nothing else.** ``host:443``,
  ``host/subpath`` and ``https://host`` are each refused outright with
  ``error parsing --hostname: invalid hostname``, and glab then builds
  ``https://<host>/api/v4/`` itself. A port or a scheme therefore cannot be
  carried at all, and a subpath instance is the dangerous one: keeping the
  netloc and dropping the path would aim every call at that domain's root. See
  `_hostname`, which refuses instead.
- **Its ``--raw-field`` is not a query parameter.** glab turns fields into query
  parameters only when a body is present; with no body it serialises them into a
  JSON POST body instead, so one ``params`` dict would have meant a query on a
  GET and a payload on a POST. They are encoded into the path here, which
  matches ``httpx`` byte for byte, repeated keys and all.

The contract is ``gitlab_direct.request``'s, unchanged: the parsed body, or
``None`` for an empty one, and ``GitLabError(status, message)`` for anything
else, with 502 for unreachable so "cannot reach" stays distinguishable from
"not allowed".
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import subprocess
from typing import Any
from urllib.parse import urlencode, urlparse

import anyio
import structlog

from local_runtime.mr_hub.gitlab_pat_store import (
    get_gitlab_pat_store,
    resolve_gitlab_url,
)
from local_runtime.settings import data_dir

logger = structlog.get_logger(__name__)

#: The budget for a whole call: spawn, upload, download and process exit, all
#: of it. ``asyncio.wait_for`` around ``communicate`` cannot be anything else.
#:
#: The number comes from the *read* half of ``gitlab_direct.TIMEOUT``
#: (``httpx2.Timeout(30.0, read=60.0)``) rather than its connect deadline,
#: because `/changes` on a large MR is the request that budget was widened for:
#: capping the CLI at 30s returned 502 where the HTTP transport waits and
#: succeeds, and the caller cannot tell that apart from an unreachable GitLab.
#:
#: Equal numbers are not equal budgets, and this is the one place the two
#: transports genuinely differ. ``TIMEOUT.read`` is a *per-read* deadline that
#: resets whenever a chunk arrives, so an HTTP call that keeps trickling has no
#: total cap at all; this one does. A `/changes` response that streams for more
#: than this in total therefore 502s here and succeeds over HTTP. No finite
#: number closes that gap, so it is stated rather than papered over -- see
#: ``test_the_cli_is_never_given_less_than_the_http_read_budget``.
TIMEOUT = 60.0

#: `HTTP/2.0 404 Not Found` -- the only part of `--include` this needs.
_STATUS_LINE = re.compile(r"^HTTP/[\d.]+\s+(\d{3})\b")

#: The binary. Kept as a name rather than a path so the shim on PATH is what
#: runs (see the module docstring); resolved through `shutil.which` so a missing
#: CLI is reported as one rather than surfacing as a bare OSError.
GLAB = "glab"


class GlabUnavailable(RuntimeError):
    """``glab`` is not on PATH, so this transport cannot serve the call.

    There is no HTTP fallback, and the name should not suggest one: with the
    transport set to ``glab``, a host without the CLI fails every MR Hub route.
    Falling back quietly would make the setting mean nothing and hide a
    half-provisioned machine, so `request` turns this into a 502 that names the
    missing CLI rather than one that reads like a network fault.
    """


class GlabHostUnsupported(RuntimeError):
    """The connected instance is not one ``glab --hostname`` can address."""


def _executable() -> str:
    found = shutil.which(GLAB)
    if found is None:
        raise GlabUnavailable("glab is not installed or not on PATH")
    return found


def _hostname(gitlab_url: str | None = None) -> str:
    """The bare host for ``--hostname``, or a refusal if glab cannot address it.

    Taken from the store's own URL, so this transport and the HTTP one can never
    disagree about which GitLab they mean.

    Three shapes of URL have no honest answer here, because ``--hostname``
    accepts a bare host and builds ``https://<host>/api/v4/`` itself. A custom
    port and an explicit scheme are both rejected by the CLI, so nothing is
    lost by saying so first. A subpath instance is the one worth the care: its
    netloc alone parses fine and sends every call to the root of that domain --
    a different GitLab, answering confidently. That is the wrong-instance bug
    ``gitlab_direct`` exists to prevent, so this refuses rather than guesses,
    and the HTTP transport keeps serving those instances.
    """

    url = (gitlab_url or resolve_gitlab_url()).strip()
    parsed = urlparse(url if "//" in url else f"https://{url}")
    host = parsed.netloc
    subpath = parsed.path.strip("/")
    if parsed.scheme != "https":
        raise GlabHostUnsupported(
            f"glab reaches https instances only, and {url} is {parsed.scheme or 'schemeless'}"
        )
    if subpath:
        raise GlabHostUnsupported(f"glab cannot address a GitLab under a subpath: {url}")
    if ":" in host:
        raise GlabHostUnsupported(f"glab cannot address a GitLab on a custom port: {url}")
    if not host:
        raise GlabHostUnsupported(f"no GitLab host to call in {url!r}")
    return host


def _config_dir() -> str:
    """A config directory of Cairnly's own, so no stored login can answer for us.

    ``glab`` reads ``~/.config/glab-cli/config.yml``, which is where
    ``glab auth login`` leaves whichever account the user signed in as. Pointing
    it at a directory under the runtime's data dir, with nothing in it, is what
    makes "this call is authorised by the stored PAT" a property of the
    construction rather than a belief about glab's precedence rules.

    Measured both ways against the real instance: with this directory empty and
    ``GITLAB_TOKEN`` set, ``glab api user`` returns 200; with the token removed
    it returns 401 rather than finding another credential.
    """

    path = data_dir() / "glab-cli"
    path.mkdir(parents=True, exist_ok=True)
    return str(path)


_ENV_ALLOWLIST = frozenset({
    "HOME", "PATH", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL",
    "SYSTEMROOT", "WINDIR", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "APPDATA",
    "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "SSL_EXTRA_CA_CERTS",
    "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
    "http_proxy", "https_proxy", "all_proxy", "no_proxy",
})


def _process_options() -> dict[str, Any]:
    return {"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}


def _env(token: str, host: str) -> dict[str, str]:
    """Only what ``glab`` needs, built from an allowlist rather than a copy.

    The list is HOME, PATH, the temp, locale, TLS and proxy variables
    (`_ENV_ALLOWLIST`), so nothing else of the parent's
    reaches the child. That matters beyond leakage here, because ``glab`` reads
    ``OAUTH_TOKEN`` as well as ``GITLAB_TOKEN`` and ``GLAB_CONFIG_DIR``
    redirects its config lookup; inheriting either would let something other
    than the stored PAT decide who this call is made as.

    ``GITLAB_HOST`` is set to agree with ``--hostname``: the flag wins, and
    agreeing is cheaper than finding out which one a future ``glab`` prefers.
    """

    env = {key: value for key, value in os.environ.items() if key in _ENV_ALLOWLIST}
    env["GITLAB_TOKEN"] = token
    env["GITLAB_HOST"] = host
    env["GLAB_CONFIG_DIR"] = _config_dir()
    # `glab` phones home for a newer release otherwise, on a call the user is
    # waiting for.
    env["GLAB_CHECK_UPDATE"] = "0"
    env.setdefault("NO_COLOR", "1")
    return env


def _as_httpx_would(value: Any) -> Any:
    """One parameter value, spelled the way ``httpx`` would spell it.

    Only booleans differ: GitLab's API spells them ``true`` and ``false``, which
    is what ``httpx`` sends, while ``urlencode`` would send ``True`` -- a word
    GitLab does not read as a boolean. No caller passes one today, which is why
    it is pinned here rather than found by the first one that does.
    """

    if isinstance(value, bool):
        return "true" if value else "false"
    return value


def _argv(
    method: str,
    path: str,
    host: str,
    params: dict[str, Any] | None,
    body: str | None,
) -> list[str]:
    argv = [_executable(), "api", "--include", "--method", method.upper(), "--hostname", host]
    if body is not None:
        # `--input -` reads the body from stdin, so a request body never lands
        # in a temp file or in the argv another process can read.
        #
        # The header is not optional, and not a precaution. `glab api` sends an
        # `--input` body with no `Content-Type` at all, and GitLab refuses every
        # one of them: `415 The provided content-type '' is not supported.`
        # Measured against the real instance on notes, discussions and merge --
        # that is every write the MR surface makes. The unit tests could not see
        # it, because they drive a subprocess double that has no opinion about
        # headers; only running the real CLI against real GitLab showed it.
        argv += ["--header", "Content-Type: application/json", "--input", "-"]
    # Query parameters go in the path, not through `--raw-field`. glab turns
    # fields into query parameters only when a body is present; with no body it
    # serialises them into a JSON POST body instead, so the same `params` would
    # mean one thing on a GET and another on a POST. `httpx` puts them in the
    # query string either way, and this has to agree with it. Encoding them here
    # also keeps glab's type inference out of it, so a branch named `123` stays
    # a string.
    query = urlencode(
        {
            key: [_as_httpx_would(item) for item in value]
            if isinstance(value, (list, tuple))
            else _as_httpx_would(value)
            for key, value in (params or {}).items()
            if value is not None
        },
        doseq=True,
    )
    target = path.lstrip("/")
    argv.append(f"{target}?{query}" if query else target)
    return argv


def _split(stdout: str) -> tuple[int | None, str]:
    """The status from ``--include``'s response line, and the body after it.

    Line endings are normalised first because ``glab`` mixes them: measured
    against the real CLI, the response line ends in a bare ``\n`` and every
    header after it in ``\r\n``, so the blank line before the body is
    ``\r\n\r\n`` and a plain ``\n\n`` appears nowhere in the output. Splitting
    on ``\n\n`` found no separator at all, which this module would then have
    reported as "GitLab unreachable" for every successful call.
    """

    head, _, body = stdout.replace("\r\n", "\n").partition("\n\n")
    if not _:
        # No blank line: either a body with no headers, or output that stopped
        # early. Neither can be read as a status, and guessing one would invent
        # a success.
        return None, stdout
    first = head.splitlines()[0] if head.splitlines() else ""
    match = _STATUS_LINE.match(first.strip())
    return (int(match.group(1)) if match else None), body


def _message(status: int, body: str) -> str:
    """The error text GitLab sent, read the way the HTTP transport reads it."""

    try:
        detail = json.loads(body)
    except ValueError:
        detail = None
    if isinstance(detail, dict):
        found = detail.get("message") or detail.get("error")
        if found:
            return str(found)
    return body.strip()[:500] or f"GitLab {status}"


async def _terminate(process: asyncio.subprocess.Process) -> None:
    """Kill a ``glab`` that is still running, and reap it before returning.

    The timeout path is the obvious caller; the cancelled one is the reason this
    exists. ``asyncio.wait_for`` turns only a genuine timeout into
    ``TimeoutError``, so a cancelled request unwound straight past that handler
    and left the child alive, writing into pipes whose reader had gone. Reaping
    needs the shielded scope ``runtime.cancellation.join_owned_task`` uses,
    because AnyIO repeats the cancellation at every await.
    """

    if process.returncode is not None:
        return
    try:
        process.kill()
    except ProcessLookupError:
        return
    with anyio.CancelScope(shield=True):
        try:
            await asyncio.wait_for(process.wait(), 3)
        except TimeoutError:
            logger.warning("glab_cli_unreaped", pid=process.pid)


async def request(
    method: str,
    path: str,
    *,
    params: dict[str, Any] | None = None,
    json_body: Any = None,
) -> Any:
    """Call ``/api/v4{path}`` through ``glab api``. Raises `GitLabError`.

    Signature and failure modes match ``gitlab_direct.request`` so the two are
    interchangeable at the call site.
    """

    from local_runtime.mr_hub.gitlab_direct import GitLabError, GitLabNotConnected

    body = None if json_body is None else json.dumps(json_body)
    token = get_gitlab_pat_store().get_token()
    if not token:
        # Never fall through unauthenticated: `glab` would then use whatever
        # login the user has in their own config, which is not the account this
        # call was made on behalf of.
        raise GitLabNotConnected("GitLab is not connected")

    try:
        host = _hostname()
        argv = _argv(method, path, host, params, body)
    except (GlabUnavailable, GlabHostUnsupported) as exc:
        raise GitLabError(502, f"GitLab unreachable: {exc}") from exc

    try:
        process = await asyncio.create_subprocess_exec(
            *argv,
            stdin=asyncio.subprocess.PIPE if body is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=_env(token, host),
            # Without CREATE_NO_WINDOW every call flashes a console on Windows,
            # and a paginated list is one call per page.
            **_process_options(),
        )
    except OSError as exc:
        raise GitLabError(502, f"GitLab unreachable: {exc}") from exc

    try:
        raw_out, raw_err = await asyncio.wait_for(
            process.communicate(body.encode() if body is not None else None),
            timeout=TIMEOUT,
        )
    except TimeoutError as exc:
        await _terminate(process)
        raise GitLabError(502, f"GitLab unreachable: glab timed out after {TIMEOUT:g}s") from exc
    except asyncio.CancelledError:
        await _terminate(process)
        raise

    stdout = raw_out.decode(errors="replace")
    stderr = raw_err.decode(errors="replace").strip()
    status, body_text = _split(stdout)

    if status is None:
        # `glab` printed something that is not a response. Its exit code does
        # not distinguish this from success, so the absence of a status line is
        # the only signal there is.
        detail = stderr or stdout.strip()[:500] or "glab returned no response"
        logger.warning("glab_cli_unreadable", method=method, path=path, detail=detail[:200])
        raise GitLabError(502, f"GitLab unreachable: {detail}")

    if status >= 400:
        message = _message(status, body_text)
        logger.warning(
            "glab_cli_error",
            method=method,
            path=path,
            status=status,
            message=str(message)[:200],
        )
        raise GitLabError(status, str(message))

    if status == 204 or not body_text.strip():
        return None
    try:
        return json.loads(body_text)
    except ValueError:
        return {"detail": body_text}
