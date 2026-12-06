"""Per-user pooling for the runtime-default MCP servers.

Runtime defaults (``mcp/defaults.py``) carry per-user auth headers (e.g. MR
Hub's Cairnly and GitLab tokens), so their connections are keyed by
``(server_id, user_id)`` in a DEDICATED :class:`McpConnections` — composite
aliases must never leak into tool listings, tracker events, or the global
config pool's refresh diffs.

Rotation: headers are baked into the transport at construction, so a rotated
token requires a FRESH server instance. Each acquisition compares a sha256
fingerprint of the would-be transport parameters against the pooled entry's and
reconnects on mismatch — the per-user analogue of the workspace refresh's
raw-config diff. An in-flight run keeps the OLD transport alive through
pydantic-ai's refcount until its turn ends.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

import structlog
from local_runtime.mcp.connections import McpConnections
from local_runtime.mcp.defaults import (
    MR_HUB_SERVER_ID,
    RUNTIME_DEFAULT_MCP_SERVERS,
    RuntimeDefaultMCPServer,
    CairnlyAccessTokenFetcher,
    CairnlyBearerAuth,
    authenticated_cairnly_user_id_from_user,
    resolve_mr_hub_mcp_url,
    cairnly_access_token_from_user,
)
from local_runtime.network.egress import register_egress_reset

logger = structlog.get_logger(__name__)

DEFAULT_ALIAS_NAMESPACE = "default"
# A build-path acquisition must never stall a chat build on a black-holed
# endpoint; failures degrade to "toolset omitted", retried on the next build.
ACQUIRE_CONNECT_TIMEOUT_SECONDS = 10.0


@dataclass(frozen=True, slots=True)
class AcquiredDefaultToolset:
    server_id: str
    toolset: Any  # the pool-held transport instance
    instructions: str | None
    server: RuntimeDefaultMCPServer | None = None

    def for_agent(self) -> Any:
        """``toolset`` as the agent sees it (tool names prefixed)."""
        return self.server.for_agent(self.toolset) if self.server is not None else self.toolset


def _fingerprint(
    server: RuntimeDefaultMCPServer,
    headers: dict[str, str] | None,
    *,
    url: str | None = None,
    extra: Mapping[str, Any] | None = None,
) -> str:
    payload = {
        "url": url or server.url,
        "tool_prefix": server.tool_prefix,
        "timeout": server.timeout,
        "headers": headers or {},
        # MR Hub injects GitLab/Harness/Cairnly tokens after build_headers — include
        # hashes so connecting a PAT forces a fresh transport.
        "extra": extra or {},
    }
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True).encode("utf-8")
    ).hexdigest()


def _token_fingerprint(token: str | None) -> str | None:
    if not token:
        return None
    return hashlib.sha256(token.encode("utf-8")).hexdigest()[:16]


class DefaultsPoolManager:
    """Owns per-user pooled connections for the runtime-default servers."""

    def __init__(
        self,
        *,
        servers: tuple[RuntimeDefaultMCPServer, ...] = RUNTIME_DEFAULT_MCP_SERVERS,
    ) -> None:
        self._servers = servers
        self._pool = McpConnections(on_state_change=self._on_state_change)
        # Fingerprints of the transport parameters each pooled entry was
        # built with (hash only — never raw tokens), keyed by pool alias.
        self._fingerprints: dict[str, str] = {}
        # Serialises the compound compare→disconnect→connect per alias; the
        # pool's own per-alias locks only cover the individual operations.
        self._alias_locks: dict[str, asyncio.Lock] = {}
        # Bumped by evict_all()/close(): an acquisition that started before
        # the bump must not install (or keep) a connection afterwards — a
        # sign-out landing inside a build's connect window would otherwise
        # leave a transport with the revoked token pooled indefinitely.
        self._generation = 0
        self._closed = False
        # Pooled transports outlive network transitions: a long-lived process
        # that survives a VPN re-handshake keeps handing MR Hub calls to
        # connections the tunnel no longer carries. The connectivity loop
        # publishes that decision (network/egress.py); this pool subscribes so
        # its entries are dropped too. Same protocol as evict_all() MINUS the
        # generation bump — a network recovery must not abort in-flight
        # acquisitions the way a sign-out does.
        self._unregister_egress_reset = register_egress_reset(
            "mcp_defaults_pool",
            self.reset_connections,
        )

    # ------------------------------------------------------------------
    # Acquisition (chat-build path)
    # ------------------------------------------------------------------

    async def acquire(
        self,
        *,
        authenticated_cairnly_user: Mapping[str, Any] | None,
        disabled_server_ids: set[str] | None = None,
        enabled_server_ids: set[str] | None = None,
        cairnly_token_fetcher: CairnlyAccessTokenFetcher | None = None,
    ) -> list[AcquiredDefaultToolset]:
        """Pooled toolsets for every enabled default server. NEVER raises;
        a server that cannot connect is omitted (and retried next build).

        ``enabled_server_ids`` opts in servers that ship with
        ``enabled_by_default=False`` (MR Hub). Without it those stay off.

        ``cairnly_token_fetcher`` (when given) makes MR Hub's remote-gateway bearer
        resolve per request instead of being baked in, so a rotated token
        reaches a live transport without a rebuild or reconnect."""
        user_id = authenticated_cairnly_user_id_from_user(authenticated_cairnly_user)
        generation = self._generation
        acquired: list[AcquiredDefaultToolset] = []
        for server in self._servers:
            if not server.is_enabled(
                authenticated_cairnly_user_id=user_id,
                disabled_server_ids=disabled_server_ids,
                enabled_server_ids=enabled_server_ids,
            ):
                continue
            try:
                toolset = await self._acquire_one(
                    server,
                    authenticated_cairnly_user=authenticated_cairnly_user,
                    user_id=user_id,
                    generation=generation,
                    enabled_server_ids=enabled_server_ids,
                    cairnly_token_fetcher=cairnly_token_fetcher,
                )
            except Exception as exc:
                logger.warning(
                    "runtime_default_mcp_connect_failed",
                    server_id=server.server_id,
                    error=str(exc),
                    error_type=type(exc).__name__,
                )
                continue
            acquired.append(
                AcquiredDefaultToolset(
                    server_id=server.server_id,
                    toolset=toolset,
                    instructions=server.instructions,
                    server=server,
                )
            )
        if self._generation != generation or self._closed:
            # Sign-out landed mid-loop: earlier-acquired entries were already
            # evicted from the pool — handing them out would let the run
            # re-enter a transport carrying the revoked token.
            return []
        return acquired

    def _transport_fingerprint(
        self,
        server: RuntimeDefaultMCPServer,
        authenticated_cairnly_user: Mapping[str, Any] | None,
        cairnly_token_fetcher: CairnlyAccessTokenFetcher | None,
    ) -> tuple[dict[str, str] | None, str]:
        """The transport headers and the fingerprint of what a pooled entry for
        ``server`` is built from.

        MR Hub resolves its URL (local vs gateway) + injects Cairnly/GitLab/Harness
        tokens inside ``build_toolset`` — fingerprint URL + token hashes so the
        pool reconnects after PAT connect/rotate (headers alone miss them).
        """
        headers = server.build_headers(authenticated_cairnly_user=authenticated_cairnly_user)
        fingerprint_url = None
        fingerprint_extra: dict[str, Any] | None = None
        if server.server_id == MR_HUB_SERVER_ID:
            fingerprint_url = resolve_mr_hub_mcp_url(server.url)
            gitlab_fp = None
            harness_fp = None
            try:
                from local_runtime.mr_hub.gitlab_pat_store import get_gitlab_pat_store
                from local_runtime.mr_hub.harness_pat_store import get_harness_pat_store

                gitlab_fp = _token_fingerprint(get_gitlab_pat_store().get_token())
                harness_fp = _token_fingerprint(get_harness_pat_store().get_token())
            except Exception:  # store optional at fingerprint time
                pass
            fingerprint_extra = {
                "gitlab": gitlab_fp,
                "harness": harness_fp,
                # A per-request bearer is not part of the transport, so a
                # rotated Cairnly token must not churn the pooled connection.
                "cairnly": (
                    "dynamic"
                    if cairnly_token_fetcher is not None
                    else _token_fingerprint(cairnly_access_token_from_user(authenticated_cairnly_user))
                ),
            }
        return headers, _fingerprint(
            server,
            headers,
            url=fingerprint_url,
            extra=fingerprint_extra,
        )

    def fingerprints(
        self,
        *,
        authenticated_cairnly_user: Mapping[str, Any] | None,
        disabled_server_ids: set[str] | None = None,
        enabled_server_ids: set[str] | None = None,
        cairnly_token_fetcher: CairnlyAccessTokenFetcher | None = None,
    ) -> dict[str, str]:
        """Fingerprint of the transport each enabled default server would get
        right now, without connecting anything.

        An agent holds the transport objects :meth:`acquire` returned. When the
        pool later replaces one (a GitLab or Harness token connected or rotated,
        the gateway URL changed) the agent keeps the old object — and its old
        credentials — until it is rebuilt. Comparing this value at the start of
        each turn tells it when that happened.
        """
        user_id = authenticated_cairnly_user_id_from_user(authenticated_cairnly_user)
        return {
            server.server_id: self._transport_fingerprint(
                server, authenticated_cairnly_user, cairnly_token_fetcher
            )[1]
            for server in self._servers
            if server.is_enabled(
                authenticated_cairnly_user_id=user_id,
                disabled_server_ids=disabled_server_ids,
                enabled_server_ids=enabled_server_ids,
            )
        }

    async def _acquire_one(
        self,
        server: RuntimeDefaultMCPServer,
        *,
        authenticated_cairnly_user: Mapping[str, Any] | None,
        user_id: str | None,
        generation: int,
        enabled_server_ids: set[str] | None = None,
        cairnly_token_fetcher: CairnlyAccessTokenFetcher | None = None,
    ) -> Any:
        alias = self._alias(server.server_id, user_id)
        headers, fingerprint = self._transport_fingerprint(
            server, authenticated_cairnly_user, cairnly_token_fetcher
        )
        async with self._lock_for(alias):
            self._check_generation(generation, alias)
            existing = self._pool.get(alias)
            if existing is not None and self._fingerprints.get(alias) == fingerprint:
                return existing
            # Stale params, a dead entry, or first use: install a FRESH
            # transport. An in-flight run holding the old instance keeps its
            # transport alive via pydantic-ai's refcount until the turn ends.
            await self._pool.disconnect(alias)
            self._fingerprints.pop(alias, None)

            if server.server_id == MR_HUB_SERVER_ID:
                # Must use build_toolset (not bare build_server): gateway URL,
                # Cairnly Bearer, on-device GitLab/Harness PATs, process_tool_call.
                instance = server.build_toolset(
                    authenticated_cairnly_user=authenticated_cairnly_user,
                    enabled_server_ids=enabled_server_ids or {MR_HUB_SERVER_ID},
                    cairnly_bearer_auth=(
                        CairnlyBearerAuth(user_id=user_id, fetch_token=cairnly_token_fetcher)
                        if cairnly_token_fetcher is not None
                        else None
                    ),
                )
                if instance is None:
                    raise RuntimeError("mr_hub_mcp toolset unavailable")
            else:
                instance = server.build_server(headers=headers)

            try:
                await asyncio.wait_for(
                    self._pool.connect(alias, instance),
                    ACQUIRE_CONNECT_TIMEOUT_SECONDS,
                )
            except BaseException:
                # Defaults are retried by the next build, not by the sweep:
                # drop the failed entry rather than leave it for background
                # reconnects with credentials nobody may ask for again.
                await self._pool.disconnect(alias)
                raise
            if self._generation != generation or self._closed:
                # Sign-out (or shutdown) happened while we were connecting:
                # tear down instead of installing past the eviction.
                await self._pool.disconnect(alias)
                self._check_generation(generation, alias)  # raises

            self._fingerprints[alias] = fingerprint
            return instance

    def _check_generation(self, generation: int, alias: str) -> None:
        if self._generation != generation or self._closed:
            raise RuntimeError(
                f"defaults pool evicted during acquisition of '{alias}'"
            )

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    async def check_health(self, **kwargs: Any) -> dict[str, bool]:
        return await self._pool.check_health(**kwargs)

    async def reset_connections(self) -> None:
        """Drop every pooled connection WITHOUT bumping the generation.

        Egress-recovery counterpart to :meth:`evict_all`: the connectivity
        loop calls this when sustained probe failures say this process's
        pooled connections went stale. In-flight runs keep their transports
        alive via the refcount until their turns end, and the next acquire()
        rebuilds every entry because the fingerprints are gone. Acquisitions
        that started before this call are NOT aborted: unlike a sign-out, a
        network recovery carries no security reason to cancel them.
        """

        if self._closed:
            return
        await self._drop_every_entry()

    async def evict_all(self) -> None:
        """Drop every pooled default connection (sign-out). In-flight runs
        keep their transports alive via the refcount until their turns end.

        Serialised with in-flight acquisitions: the generation bump aborts
        acquisitions that haven't connected yet, and taking every known alias
        lock queues this eviction behind ones mid-connect so their freshly
        installed entries are torn down too."""
        self._generation += 1
        await self._drop_every_entry()

    async def _drop_every_entry(self) -> None:
        """Disconnect every pooled entry under its alias lock.

        Shared by sign-out (:meth:`evict_all`, which bumps the generation
        first) and egress recovery (:meth:`reset_connections`, which must
        not). Taking every known alias lock queues this behind acquisitions
        mid-connect so their freshly installed entries are torn down too.
        """
        aliases = (
            set(self._alias_locks)
            | self._pool.connected_aliases()
            | self._pool.dead_aliases()
        )
        for alias in sorted(aliases):
            async with self._lock_for(alias):
                await self._pool.disconnect(alias)
                self._fingerprints.pop(alias, None)
        self._fingerprints.clear()

    async def close(self) -> None:
        self._unregister_egress_reset()
        self._closed = True
        await self.evict_all()
        await self._pool.close()
        self._fingerprints.clear()

    # ------------------------------------------------------------------
    # Internals
    # ------------------------------------------------------------------

    @staticmethod
    def _alias(server_id: str, user_id: str | None) -> str:
        return f"{DEFAULT_ALIAS_NAMESPACE}::{server_id}::{user_id or 'anon'}"

    def _lock_for(self, alias: str) -> asyncio.Lock:
        lock = self._alias_locks.get(alias)
        if lock is None:
            lock = self._alias_locks[alias] = asyncio.Lock()
        return lock

    async def _on_state_change(
        self, alias: str, state: str, error: str | None
    ) -> None:
        # Log-only: defaults have no tracker/UI events today (marketplace
        # metadata is their surface). Never log the full user id.
        namespace, _, rest = alias.partition("::")
        server_id, _, user_id = rest.partition("::")
        logger.info(
            "runtime_default_mcp_state",
            server_id=server_id,
            user=user_id[:8],
            state=state,
            error=error,
        )
