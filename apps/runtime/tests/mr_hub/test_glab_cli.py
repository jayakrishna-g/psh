"""The ``glab`` transport answers exactly as the HTTP one does.

Two of ``glab``'s behaviours are the reason this file is long: it picks the
instance from the current directory when not told which to use, and it exits 0
on failure. Both were measured against the real CLI, and both would be silent
in production -- the first sends the token to the wrong host, the second turns
every GitLab error into a payload the caller reads as data. Each has a test
here that fails if the guard is removed.
"""

from __future__ import annotations

import json
from typing import Any

import pytest
from local_runtime.mr_hub import glab_cli
from local_runtime.mr_hub.gitlab_direct import GitLabError, GitLabNotConnected


class _Process:
    """An `asyncio` subprocess double, returning one canned glab run."""

    def __init__(self, stdout: str = "", stderr: str = "", *, hang: bool = False) -> None:
        self._stdout = stdout.encode()
        self._stderr = stderr.encode()
        self._hang = hang
        self.killed = False
        self.returncode: int | None = None
        self.pid = 4242
        self.stdin_payload: bytes | None = None

    async def communicate(self, payload: bytes | None = None) -> tuple[bytes, bytes]:
        self.stdin_payload = payload
        if self._hang:
            import asyncio

            await asyncio.sleep(3600)
        return self._stdout, self._stderr

    def kill(self) -> None:
        self.killed = True

    async def wait(self) -> int:
        self.returncode = -9
        return -9


@pytest.fixture
def glab(monkeypatch, tmp_path) -> dict[str, Any]:
    """A connected store, a glab on PATH, and the argv/env of the last call."""

    seen: dict[str, Any] = {}

    class _Store:
        @staticmethod
        def get_token() -> str:
            return "test-pat-test-token"

    monkeypatch.setattr(glab_cli, "get_gitlab_pat_store", lambda: _Store())
    monkeypatch.setattr(glab_cli, "resolve_gitlab_url", lambda: "https://gitlab.example.com")
    monkeypatch.setattr(glab_cli.shutil, "which", lambda _name: "/usr/bin/glab")
    # `_config_dir` creates a directory; keep it out of the real data dir.
    config_root = tmp_path / "data"
    monkeypatch.setattr(glab_cli, "data_dir", lambda: config_root)
    seen["config_root"] = config_root

    def install(stdout: str = "", stderr: str = "", *, hang: bool = False) -> _Process:
        process = _Process(stdout, stderr, hang=hang)

        async def _exec(*argv: str, **kwargs: Any) -> _Process:
            seen["argv"] = list(argv)
            seen["env"] = kwargs.get("env") or {}
            seen["kwargs"] = kwargs
            return process

        monkeypatch.setattr(glab_cli.asyncio, "create_subprocess_exec", _exec)
        return process

    seen["install"] = install
    return seen


def _ok(body: str, status: str = "200 OK") -> str:
    r"""One glab run's stdout, with the line endings glab really emits.

    Measured against glab 1.22 and the real instance: the response line ends in
    a bare ``\n`` and every header after it in ``\r\n``, so the blank line before
    the body is ``\r\n\r\n`` and a plain ``\n\n`` appears nowhere in the output.

    This fixture used to be uniformly CRLF, which is the shape that hides the
    bug `_split` exists for: against uniform CRLF an implementation that
    partitioned on ``\r\n\r\n`` alone would pass every test here and then find
    no separator at all in real output -- reported as "GitLab unreachable" for
    every *successful* call. `test_the_fixture_is_the_shape_glab_really_emits`
    pins the fixture itself so it cannot drift back.
    """

    return f"HTTP/2.0 {status}\nContent-Type: application/json\r\n\r\n{body}"


def test_the_fixture_is_the_shape_glab_really_emits() -> None:
    r"""The evidence under every test in this file, checked against the measurement.

    `_split`'s docstring describes mixed endings; a fixture that did not have
    them left that claim untested, which is what the review found. Two things
    are pinned: the status line is *not* CRLF-terminated, and the separator a
    naive implementation would look for is absent -- so normalising first is
    load-bearing rather than defensive.
    """

    raw = _ok("{}")

    assert raw.startswith("HTTP/2.0 200 OK\n")
    assert "\r\n\r\n" in raw
    assert "\n\n" not in raw


# --------------------------------------------------------------------------
# The instance is named explicitly, every time
# --------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_every_call_names_the_host_it_means(glab) -> None:
    """`glab api` with no `--hostname` reads the git remote of whatever
    directory it runs in, and falls back to gitlab.com.

    Measured against the real CLI: from a non-repo directory with an internal
    token it returned 401 from gitlab.com -- the user's token sent to a host
    nobody asked for. The runtime calls this from wherever it happens to be, so
    the host has to come from the store rather than from the cwd. This is the
    same wrong-instance bug `gitlab_direct`'s own docstring was written about.
    """

    glab["install"](_ok("{}"))

    await glab_cli.request("GET", "/projects/1")

    argv = glab["argv"]
    assert "--hostname" in argv
    assert argv[argv.index("--hostname") + 1] == "gitlab.example.com"


@pytest.mark.asyncio
async def test_the_token_goes_in_the_environment_not_the_arguments(glab) -> None:
    """A token in argv is readable by any process that can list processes."""

    glab["install"](_ok("{}"))

    await glab_cli.request("GET", "/projects/1")

    assert glab["env"]["GITLAB_TOKEN"] == "test-pat-test-token"
    assert not any("test-pat-test-token" in arg for arg in glab["argv"])


@pytest.mark.asyncio
async def test_an_unconnected_store_never_reaches_the_cli(glab, monkeypatch) -> None:
    """`glab` would otherwise authenticate as whoever the user logged in as.

    Falling through to the CLI's own config would make the call succeed under
    an identity this request was not made on behalf of, which is worse than
    failing.
    """

    class _Empty:
        @staticmethod
        def get_token() -> None:
            return None

    monkeypatch.setattr(glab_cli, "get_gitlab_pat_store", lambda: _Empty())
    glab["install"](_ok("{}"))

    with pytest.raises(GitLabNotConnected):
        await glab_cli.request("GET", "/projects/1")

    assert "argv" not in glab


# --------------------------------------------------------------------------
# A failure is a failure, whatever the exit code says
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("status", "body", "expected_status", "expected_message"),
    [
        ("404 Not Found", '{"message":"404 Project Not Found"}', 404, "404 Project Not Found"),
        ("401 Unauthorized", '{"message":"401 Unauthorized"}', 401, "401 Unauthorized"),
        ("403 Forbidden", '{"error":"insufficient_scope"}', 403, "insufficient_scope"),
        ("500 Internal Server Error", "upstream exploded", 500, "upstream exploded"),
        ("422 Unprocessable", "", 422, "GitLab 422"),
    ],
)
@pytest.mark.asyncio
async def test_a_gitlab_error_is_raised_and_not_returned(
    glab, status, body, expected_status, expected_message
) -> None:
    """`glab api` exits 0 on a 404 and on a 401.

    Measured, both of them: the error JSON goes to stdout and the exit status
    is 0, so reading the exit code would have handed `{"message": "404 Project
    Not Found"}` back as the merge request. The status comes from
    `--include`'s response line instead, and the message is read the way the
    HTTP transport reads it so the two cannot disagree.
    """

    glab["install"](_ok(body, status))

    with pytest.raises(GitLabError) as error:
        await glab_cli.request("GET", "/projects/1")

    assert error.value.status_code == expected_status
    assert expected_message in str(error.value.message)


@pytest.mark.asyncio
async def test_output_with_no_response_line_is_unreachable_not_success(glab) -> None:
    """No status line means no answer, and the exit code cannot say otherwise.

    Treating unparseable output as success is the same mistake as trusting the
    exit code, one step further on.
    """

    glab["install"]("glab: something went very wrong", "glab: not logged in")

    with pytest.raises(GitLabError) as error:
        await glab_cli.request("GET", "/projects/1")

    assert error.value.status_code == 502
    assert "not logged in" in str(error.value.message)


@pytest.mark.asyncio
async def test_a_missing_cli_reads_as_unreachable(glab, monkeypatch) -> None:
    """502, not 401: "no glab here" is not "you may not"."""

    monkeypatch.setattr(glab_cli.shutil, "which", lambda _name: None)
    glab["install"](_ok("{}"))

    with pytest.raises(GitLabError) as error:
        await glab_cli.request("GET", "/projects/1")

    assert error.value.status_code == 502


@pytest.mark.asyncio
async def test_a_hung_cli_is_killed_and_reported(glab, monkeypatch) -> None:
    """A CLI that never returns must not hold the request open forever."""

    monkeypatch.setattr(glab_cli, "TIMEOUT", 0.05)
    process = glab["install"](hang=True)

    with pytest.raises(GitLabError) as error:
        await glab_cli.request("GET", "/projects/1")

    assert error.value.status_code == 502
    assert process.killed is True
    assert process.returncode == -9  # reaped on the timeout path too


# --------------------------------------------------------------------------
# The body it returns is the body the HTTP transport returns
# --------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_json_body_comes_back_parsed(glab) -> None:
    glab["install"](_ok('{"iid": 1012, "state": "opened"}'))

    assert await glab_cli.request("GET", "/projects/1/merge_requests/1012") == {
        "iid": 1012,
        "state": "opened",
    }


@pytest.mark.parametrize("status", ["204 No Content", "200 OK"])
@pytest.mark.asyncio
async def test_an_empty_body_comes_back_as_none(glab, status) -> None:
    """``gitlab_direct`` returns None for 204 and for an empty 200."""

    glab["install"](_ok("", status))

    assert await glab_cli.request("DELETE", "/projects/1/merge_requests/1") is None


@pytest.mark.asyncio
async def test_a_non_json_body_is_wrapped_the_same_way(glab) -> None:
    """``{"detail": text}`` is what the HTTP transport does with one."""

    glab["install"](_ok("plain text answer"))

    assert await glab_cli.request("GET", "/projects/1") == {"detail": "plain text answer"}


# --------------------------------------------------------------------------
# The request it builds is the request that was asked for
# --------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_the_method_is_passed_through(glab) -> None:
    glab["install"](_ok("{}"))

    await glab_cli.request("put", "/projects/1")

    argv = glab["argv"]
    assert argv[argv.index("--method") + 1] == "PUT"


@pytest.mark.asyncio
async def test_a_body_declares_its_content_type(glab) -> None:
    """`glab api --input -` sends the body with no `Content-Type`.

    Measured against the real instance: GitLab answers every such write with
    `415 The provided content-type '' is not supported.` -- notes, discussions
    and merge, which is every write the MR surface makes. Nothing in the CLI's
    own output hints at it; the reads all pass, so the transport looks healthy
    until something tries to write.

    This assertion is the whole guard. The test above it only proves the body
    reaches stdin, and a double has no opinion about headers, so without this
    line the 415 comes back the moment the header is dropped.
    """

    glab["install"](_ok("{}"))

    await glab_cli.request("POST", "/projects/1/notes", json_body={"body": "hi"})

    argv = glab["argv"]
    assert "--header" in argv
    assert argv[argv.index("--header") + 1] == "Content-Type: application/json"


@pytest.mark.asyncio
async def test_parameters_go_in_the_query_string_not_the_body(glab) -> None:
    """glab puts `--raw-field` in the query string only when a body is present.

    With no body it serialises the same fields into a JSON POST body instead, so
    one `params` dict would mean a query on a GET and a payload on a POST --
    while `httpx` puts it in the query string either way. Encoding it into the
    path keeps the two transports saying the same thing, and keeps glab's type
    inference out of it: a branch named `123` stays a string, and `None` is
    dropped rather than sent as the word "None".
    """

    glab["install"](_ok("{}"))

    await glab_cli.request(
        "GET", "/projects/1/merge_requests", params={"source_branch": "123", "state": None}
    )

    argv = glab["argv"]
    assert argv[-1] == "projects/1/merge_requests?source_branch=123"
    assert "--raw-field" not in argv
    assert "--field" not in argv


@pytest.mark.asyncio
async def test_a_repeated_parameter_stays_repeated(glab) -> None:
    """GitLab's own list filters repeat the key: `iids[]=1&iids[]=2`.

    `httpx` expands a list that way; collapsing it to one `iids[]=[1, 2]` asks
    GitLab for an MR whose iid is the text of a Python list, which it answers
    with an empty page rather than an error. No caller passes a list today,
    which is exactly why this is pinned here instead of being found later.
    """

    glab["install"](_ok("{}"))

    await glab_cli.request("GET", "/projects/1/merge_requests", params={"iids[]": [7, 9]})

    assert glab["argv"][-1] == "projects/1/merge_requests?iids%5B%5D=7&iids%5B%5D=9"


@pytest.mark.asyncio
async def test_parameters_survive_a_write(glab) -> None:
    """A write with both a body and parameters keeps them apart."""

    process = glab["install"](_ok("{}"))

    await glab_cli.request(
        "POST", "/projects/1/notes", params={"per_page": 100}, json_body={"body": "hi"}
    )

    argv = glab["argv"]
    assert argv[-1] == "projects/1/notes?per_page=100"
    assert json.loads((process.stdin_payload or b"").decode()) == {"body": "hi"}


@pytest.mark.asyncio
async def test_a_request_body_goes_over_stdin(glab) -> None:
    """Not a temp file and not argv: a body can carry a comment the user wrote."""

    process = glab["install"](_ok("{}"))

    await glab_cli.request("POST", "/projects/1/notes", json_body={"body": "looks good"})

    argv = glab["argv"]
    assert argv[argv.index("--input") + 1] == "-"
    assert json.loads((process.stdin_payload or b"").decode()) == {"body": "looks good"}


@pytest.mark.asyncio
async def test_the_path_is_passed_without_a_leading_slash(glab) -> None:
    """`glab api /projects/1` and `glab api projects/1` are not the same call."""

    glab["install"](_ok("{}"))

    await glab_cli.request("GET", "/projects/1/merge_requests/2")

    assert glab["argv"][-1] == "projects/1/merge_requests/2"


# --------------------------------------------------------------------------
# The child process does not outlive the call
# --------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_a_cancelled_call_kills_the_cli(glab) -> None:
    """`wait_for` turns a timeout into `TimeoutError`, and nothing else.

    A cancelled caller unwinds straight past that handler, so before this the
    child stayed alive writing into pipes whose reader had gone. Cancellation is
    ordinary here -- closing the MR tab mid-load is a cancelled request -- so
    the leak would have been per abandoned call, not per crash.
    """

    import asyncio as aio

    process = glab["install"](hang=True)
    task = aio.ensure_future(glab_cli.request("GET", "/projects/1"))
    await aio.sleep(0.05)

    task.cancel()
    with pytest.raises(aio.CancelledError):
        await task

    assert process.killed is True
    # Reaped, not merely signalled. `_terminate` waits inside a shielded scope
    # for exactly this reason, and asserting only the kill left that wait
    # untested: a killed child nobody waits on is a zombie until the parent
    # exits. `returncode` is set by `wait()` alone, so this fails if the
    # shielded `await process.wait()` is removed.
    assert process.returncode == -9


# --------------------------------------------------------------------------
# The instance has to be one glab can actually address
# --------------------------------------------------------------------------
@pytest.mark.parametrize(
    ("url", "because"),
    [
        ("https://gitlab.example.com:8443", "custom port"),
        ("https://example.com/gitlab", "subpath"),
        ("http://gitlab.example.com", "https instances only"),
        ("https://", "no GitLab host"),
    ],
)
def test_the_hostname_refuses_what_glab_cannot_address(url, because) -> None:
    """`--hostname` takes a bare host: measured, it rejects ':' and '/' outright.

    The subpath case is the one that needs refusing rather than trimming. Its
    netloc parses fine on its own, so keeping it would send every call to the
    root of that domain -- a different GitLab, answering confidently. That is
    the wrong-instance bug `gitlab_direct` was written to remove, so an instance
    glab cannot express has to fail loudly and stay on HTTP.
    """

    with pytest.raises(glab_cli.GlabHostUnsupported) as error:
        glab_cli._hostname(url)

    assert because in str(error.value)


def test_a_plain_https_host_is_what_gets_passed() -> None:
    assert glab_cli._hostname("https://gitlab.example.com/") == "gitlab.example.com"


@pytest.mark.asyncio
async def test_an_unaddressable_instance_reads_as_unreachable(glab, monkeypatch) -> None:
    """502 and a message naming the reason, not a wrong-instance answer."""

    monkeypatch.setattr(glab_cli, "resolve_gitlab_url", lambda: "https://example.com/gitlab")
    glab["install"](_ok("{}"))

    with pytest.raises(GitLabError) as error:
        await glab_cli.request("GET", "/projects/1")

    assert error.value.status_code == 502
    assert "subpath" in str(error.value.message)
    assert "argv" not in glab


# --------------------------------------------------------------------------
# What the child is allowed to inherit
# --------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_no_inherited_credential_reaches_the_cli(glab, monkeypatch) -> None:
    """`glab` reads `OAUTH_TOKEN` too, and `GLAB_CONFIG_DIR` moves its config.

    Copying `os.environ` left the guarantee resting on whichever of those a
    given glab version prefers. An allowlist makes it structural: neither
    variable survives, so the stored PAT is the only credential in the child.
    """

    monkeypatch.setenv("OAUTH_TOKEN", "someone-elses-token")
    monkeypatch.setenv("GLAB_CONFIG_DIR", "/home/someone/.config/glab-cli")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "unrelated-but-inherited")
    glab["install"](_ok("{}"))

    await glab_cli.request("GET", "/projects/1")

    env = glab["env"]
    assert "OAUTH_TOKEN" not in env
    assert "AWS_SECRET_ACCESS_KEY" not in env
    assert env["GITLAB_TOKEN"] == "test-pat-test-token"
    assert env["GLAB_CONFIG_DIR"] == str(glab["config_root"] / "glab-cli")


@pytest.mark.asyncio
async def test_the_cli_runs_without_a_console_window(glab, monkeypatch) -> None:
    """On Windows every call would otherwise flash a console, once per page.

    The runtime has no console of its own -- it is a child of the Electron main
    process -- so every call carries the no-console creation flag there.

    The helper is stubbed rather than called, because on a non-Windows runner it
    returns an empty dict and asserting that an empty dict arrived would pass
    just as well with the call deleted.
    """

    monkeypatch.setattr(
        glab_cli, "_process_options", lambda: {"creationflags": 0x08000000}
    )
    glab["install"](_ok("{}"))

    await glab_cli.request("GET", "/projects/1")

    assert glab["kwargs"].get("creationflags") == 0x08000000


# --------------------------------------------------------------------------
# The two transports agree on what they will wait for
# --------------------------------------------------------------------------
def test_the_cli_is_never_given_less_than_the_http_read_budget() -> None:
    """Equal numbers, different budgets -- so the relation is what gets pinned.

    `gitlab_direct` grants a 60s *read* budget deliberately, for slow MR diffs;
    a 30s cap on the CLI returned 502 on exactly those requests, and a 502 is
    indistinguishable from an unreachable GitLab at the call site. That is the
    regression worth a test.

    It is not parity, and this test no longer claims it is. `TIMEOUT.read`
    resets on every chunk received, so a trickling HTTP response has no total
    cap; `glab_cli.TIMEOUT` covers the whole call and does. The CLI is
    therefore strictly stricter, and no finite number would change that -- what
    can be guaranteed is that it is never given *less*.
    """

    from local_runtime.mr_hub import gitlab_direct

    assert glab_cli.TIMEOUT >= gitlab_direct.TIMEOUT.read


@pytest.mark.asyncio
async def test_a_boolean_parameter_is_spelled_the_way_gitlab_spells_it(glab) -> None:
    """`httpx` sends `true`; `urlencode` would send `True`.

    GitLab reads `True` as neither true nor false. No caller passes a boolean
    today, so this is pinned rather than discovered.
    """

    glab["install"](_ok("{}"))

    await glab_cli.request(
        "GET", "/projects/1/merge_requests", params={"squash": True, "wip": False}
    )

    assert glab["argv"][-1] == "projects/1/merge_requests?squash=true&wip=false"
