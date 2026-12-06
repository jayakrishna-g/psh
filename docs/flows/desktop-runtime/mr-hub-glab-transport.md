# MR Hub Over The `glab` CLI

MR Hub's on-device GitLab calls can be carried by the `glab` CLI instead of
`httpx`. The switch is off by default and is not a migration: both transports
are kept, and `gitlab_direct.request` is the only place that chooses.

## The Switch

`CAIRNLY_MR_HUB_TRANSPORT` — `http` (the default, and anything unrecognised) or
`glab`.

The variable is read on every call, not cached, so the transport can be changed
under a running Runtime without a restart. An unrecognised value keeps HTTP and
logs `gitlab_transport_unrecognised` once per distinct value: `glab-cli`,
`glab=1` and `cli` are all plausible things to write, and none of them turns the
CLI on.

```text
mr_hub routes -> gitlab_direct.request -> httpx           (CAIRNLY_MR_HUB_TRANSPORT unset)
                                      \-> glab_cli.request -> glab api  (=glab)
```

## What The Switch Covers

One branch in `gitlab_direct.request` decides the transport, so the switch
reaches exactly the routes that call it — nine of the fifteen that reach GitLab
from this device. `get_merge_request` and `list_merge_requests` are included,
since both are built on `request`.

| Route | Transport |
| --- | --- |
| `GET /mr/list` | the switch |
| `GET /mr/{project}/{iid}` | the switch |
| `GET /mr/{project}/{iid}/changes` | the switch |
| `GET /mr/{project}/{iid}/discussions` | the switch |
| `GET /mr/{project}/{iid}/approvals` | the switch |
| `POST /mr/{project}/{iid}/comments` | the switch |
| `POST /mr/{project}/{iid}/approve`, `/unapprove` | the switch |
| `PUT /mr/{project}/{iid}/merge` | the switch |
| `POST /mr/{project}/{iid}/discussions/{id}/reply` | **always httpx** |
| `PUT /mr/{project}/{iid}/discussions/{id}` (resolve) | **always httpx** |
| `GET /mr/by-source` | **always httpx** |
| `GET /gitlab/project`, `GET /gitlab/projects` | **always httpx** |
| `POST /mr` (create) | **always httpx** |

The six in the second group build their own client with `make_http_client`
rather than going through `gitlab_direct.request`, so they ignore the variable
in both directions. Two of them are writes a reviewer makes constantly —
replying to a thread and resolving one — so with the CLI on, MR Hub reads and
comments over `glab` while thread replies still leave over `httpx`. That is the
current state, not a design: moving them onto `request` is the rest of the job.
`test_these_routes_ignore_the_switch` pins the split so this table and the code
cannot drift apart again.

The MR Hub **MCP server** is a separate path and is not affected by this
variable either.

## Confirming Which Transport Is Live

`GET /gitlab/status` reports `transport`: `http` or `glab`, as resolved on that
call. It is the transport in force, not the string that was set — a mistyped
`glab-cli` reads back as `http`, which is the case worth seeing, since it looks
valid to whoever set it. Without this the only way to prove a rollout had taken
effect was to break `glab` and watch for a `502`, and on a packaged desktop the
runtime's environment comes from the Electron parent, where nobody can check it
by hand.

## Why

`.cairnly/Agents.md` makes `glab` the project's GitLab interface, and an agent on
this machine can run it from a shell. With this transport on, everything the MR
surface can do is something an agent can do too, with the same credential and
the same instance.

## Prerequisites And Failure Modes

| Condition | Result |
| --- | --- |
| `glab` not on `PATH` | Every route in the covered set above fails with `502` naming the missing CLI; the six httpx-only routes keep working. There is no automatic fallback to HTTP; the setting would mean nothing if there were |
| Instance on a custom port, under a subpath, or not `https` | `502` naming the reason, because `glab api --hostname` takes a bare host and builds `https://<host>/api/v4/` itself. Those instances must stay on HTTP |
| No GitLab PAT stored | `GitLabNotConnected`, before the CLI is reached, so a stored `glab auth login` can never answer for Cairnly |
| Call exceeds 60s | `502`. The number is the read half of `gitlab_direct.TIMEOUT`, which exists for slow MR diffs — but it is a *whole-call* budget here (spawn, upload, download, exit), while httpx's resets on every chunk received. So the CLI is strictly the stricter of the two, and a `/changes` response that streams for over 60s in total fails here and succeeds over HTTP. No finite number closes that gap; the test pins only that the CLI is never given *less* |
| Caller cancelled | The child is killed and reaped before the cancellation propagates |

## Credentials

The PAT comes from the same encrypted store the HTTP transport uses, and is
passed in the child's environment, never in `argv` where another process could
read it.

The child's environment is an allowlist — `_ENV_ALLOWLIST` in `glab_cli.py`,
so `HOME`, `PATH`, temp, locale, TLS and proxy variables and nothing else —
plus `GITLAB_TOKEN`, `GITLAB_HOST`, `GLAB_CONFIG_DIR` and `GLAB_CHECK_UPDATE`.
Two inherited variables are the reason it is an allowlist rather than a copy:
`glab` also reads `OAUTH_TOKEN`, and `GLAB_CONFIG_DIR` redirects its config
lookup, so inheriting either would let something other than the stored PAT
decide who a call is made as.

`GLAB_CONFIG_DIR` points at `<data dir>/glab-cli`, which Cairnly owns and leaves
empty, so the user's own `glab auth login` is not merely outranked — it is not
visible. Measured both ways against a real instance: with that directory empty
and `GITLAB_TOKEN` set, `glab api user` returns `200`; with the token removed it
returns `401` rather than finding another credential.

## What Is Not Done Here

Nothing switches MR Hub onto the CLI. Flipping the default is a separate change
with its own review, because it changes the transport for every existing user.
