"""Auth facade — wraps the auth store + the Supabase Auth client.

The facade owns auth-token persistence, Supabase round-trips (refresh,
validation, sign-out), and the multi-user data scope migration logic. Holds no
chat or workspace state.

A stored session is ``{session_token, access_token, refresh_token, expires_at,
user, provider: "supabase"}``. ``session_token`` and ``access_token`` both hold
the current Supabase access token (a short-lived JWT); ``expires_at`` is its
Unix expiry. This runtime is the only holder of the refresh token: refresh
tokens rotate and Supabase signs out every holder when a spent one is replayed,
so SSH-remote runtimes and the embedded web-client are only ever handed access
tokens, and a payload staged without ``refresh_token`` is never refreshed here.
"""

from __future__ import annotations

import asyncio
import os
import time
from copy import deepcopy
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

import aiosqlite
import structlog
from zod_sdk.auth import SupabaseAuthClient, SupabaseAuthError, session_expires_at, to_zod_user

from local_runtime.auth.ports import BaseAuthStore
from local_runtime.network import errors as http_errors
from local_runtime.network.http import make_http_client, make_local_http_client
from local_runtime.persistence.auth.kv_store import KeyValueAuthStore, build_filetree_kv
from local_runtime.persistence.scope_migration import RuntimeScopeMigrator
from local_runtime.persistence.sql.auth_token_store import SqliteAuthTokenStore
from local_runtime.persistence.sql.engine import open_db
from local_runtime.settings import RuntimeSettings, data_dir

logger = structlog.get_logger(__name__)

_AUTH_CACHE_UNSET = object()
AUTH_VALIDATION_TTL_SECONDS = 60.0
#: Refresh the access token this long before it expires. Desktop re-checks
#: whoami 60 s before ``session_expires_at``, so that check always refreshes.
ACCESS_TOKEN_REFRESH_LEEWAY_SECONDS = 120.0
SESSION_PROVIDER = "supabase"


@dataclass(frozen=True)
class AuthenticatedAccount:
    """Token-free ownership handle for an authenticated account generation."""

    user_id: str
    generation: int


def _create_auth_store(
    *,
    session_factory: Any = None,
    auth_path: Path | None = None,
) -> BaseAuthStore:
    if auth_path is not None:
        # File-backed: a py-key-value-aio file-tree store rooted next to the
        # legacy auth.json location. The library owns durability + 0600 perms.
        return KeyValueAuthStore(build_filetree_kv(auth_path.with_name("auth-store")))
    if session_factory is not None:
        return SqliteAuthTokenStore(session_factory)
    raise ValueError("Either session_factory or auth_path must be provided.")


async def stage_scoped_auth_payload(
    target_user_id: str,
    auth_payload: dict[str, Any],
    *,
    storage_owner: Any = None,
) -> None:
    """Persist auth into the same user-scoped store used by the daemon."""
    resolved_target = target_user_id.strip()
    if not resolved_target:
        raise ValueError("A non-empty user id is required")
    if not AuthFacade.access_token_from_payload(auth_payload):
        raise ValueError("Auth payload is missing a session token")

    from local_runtime.runtime.ownership import StorageOwnedError, StorageOwner

    target_data_dir = data_dir(resolved_target)
    if storage_owner is not None:
        if storage_owner.data_root != target_data_dir.resolve():
            raise ValueError("Storage lease does not cover the target auth scope")
        await _stage_scoped_auth_locally(target_data_dir, auth_payload)
        return
    owner = StorageOwner(data_root=target_data_dir, database=target_data_dir / "zod.db")
    try:
        owner.acquire()
    except StorageOwnedError:
        # An online scope must change auth through its owner, so its caches
        # and generation change along with the durable credential.
        from local_runtime.cli.discovery import _runtime_status

        status = await asyncio.to_thread(
            _runtime_status, RuntimeSettings(scope_user_id=resolved_target)
        )
        if not status.get("healthy") or not status.get("storage_owner_id"):
            raise
        token = status.get("token")
        async with make_local_http_client(timeout=10) as client:
            response = await client.post(
                f"http://127.0.0.1:{status['port']}/api/auth/stage-session",
                headers={"Authorization": f"Bearer {token}"} if token else {},
                json={"user_id": resolved_target, "payload": auth_payload},
            )
            response.raise_for_status()
        return
    try:
        await _stage_scoped_auth_locally(target_data_dir, auth_payload)
    finally:
        owner.release()


async def _stage_scoped_auth_locally(target_data_dir: Path, auth_payload: dict[str, Any]) -> None:
    from local_runtime.persistence.sql.session import (
        create_engine,
        create_session_factory,
        init_tables,
    )

    target_data_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name != "nt":
        target_data_dir.chmod(0o700)

    target_engine = await create_engine(target_data_dir / "zod.db")
    try:
        await init_tables(target_engine)
        target_sf = create_session_factory(target_engine)
        await SqliteAuthTokenStore(target_sf).save(auth_payload)
    finally:
        await target_engine.dispose()


class AuthFacade:
    """User identity, auth token persistence, and scope migration.

    Has no knowledge of chats, sessions, or workspaces — purely identity
    and credentials.
    """

    def __init__(
        self,
        settings: RuntimeSettings,
        db: aiosqlite.Connection,
        *,
        session_factory: Any = None,
    ) -> None:
        self.settings = settings
        self.db = db
        self.store: BaseAuthStore = _create_auth_store(
            session_factory=session_factory,
            auth_path=settings.auth_path,
        )
        self._auth_cache_lock = asyncio.Lock()
        self._auth_payload_cache: dict[str, Any] | None | object = _AUTH_CACHE_UNSET
        self._auth_user_validated_at: float | None = None
        self._auth_generation = 0
        self.auth_validation_ttl_seconds = AUTH_VALIDATION_TTL_SECONDS
        self.supabase = SupabaseAuthClient(
            url=settings.supabase_url,
            anon_key=settings.supabase_anon_key,
            # On the process transport, like every runtime request.
            http_client_factory=make_http_client,
        )
        # One refresh at a time: a refresh token can be spent only once.
        self._refresh_lock = asyncio.Lock()
        # Optional sink for auth-domain signal names ("authenticated",
        # "logged_out", "refresh_started"). The facade stays free of bus/state-
        # machine knowledge (see class docstring); the composition root binds a
        # callback that drives the Auth state machine. Exceptions are swallowed
        # so a misbehaving listener never breaks auth.
        self._auth_event_callback: Any = None

    def set_auth_event_callback(self, callback: Any) -> None:
        """Bind a ``callback(signal_name: str)`` invoked at auth mutations."""
        self._auth_event_callback = callback

    def _emit_auth_event(self, signal: str) -> None:
        callback = self._auth_event_callback
        if callback is None:
            return
        try:
            callback(signal)
        except Exception:  # pragma: no cover - defensive
            logger.warning("auth event callback failed", signal=signal, exc_info=True)

    @staticmethod
    def access_token_from_payload(payload: dict[str, Any] | None) -> str | None:
        if not isinstance(payload, dict):
            return None
        token = payload.get("session_token")
        if not isinstance(token, str) or not token:
            token = payload.get("access_token")
        return token if isinstance(token, str) and token else None

    @staticmethod
    def _user_from_payload(payload: dict[str, Any] | None) -> dict[str, Any] | None:
        if not isinstance(payload, dict):
            return None
        user = payload.get("user")
        if isinstance(user, dict):
            return user
        if any(key in payload for key in ("id", "email", "name", "username")):
            return payload
        return None

    def _set_cached_payload(
        self,
        payload: dict[str, Any] | None,
        *,
        user_validated_at: float | None = None,
    ) -> None:
        self._auth_payload_cache = dict(payload) if isinstance(payload, dict) else None
        if self.access_token_from_payload(payload) and self._user_from_payload(payload):
            self._auth_user_validated_at = (
                user_validated_at if user_validated_at is not None else time.monotonic()
            )
        else:
            self._auth_user_validated_at = None

    async def load_auth_payload(self, *, force: bool = False) -> dict[str, Any] | None:
        if not force and self._auth_payload_cache is not _AUTH_CACHE_UNSET:
            return cast(dict[str, Any] | None, self._auth_payload_cache)

        async with self._auth_cache_lock:
            if not force and self._auth_payload_cache is not _AUTH_CACHE_UNSET:
                return cast(dict[str, Any] | None, self._auth_payload_cache)
            payload = await self.store.load()
            self._set_cached_payload(payload)
            return cast(dict[str, Any] | None, self._auth_payload_cache)

    @staticmethod
    def payload_from_session(session: dict[str, Any], *, user: dict[str, Any] | None = None) -> dict[str, Any]:
        """The stored auth payload for a Supabase session."""

        access_token = str(session.get("access_token") or "")
        supabase_user = session.get("user")
        zod_user = to_zod_user(supabase_user) if isinstance(supabase_user, dict) else None
        payload: dict[str, Any] = {
            "session_token": access_token,
            "access_token": access_token,
            "provider": SESSION_PROVIDER,
            "expires_at": session_expires_at(session),
            "user": zod_user if zod_user and zod_user.get("id") else user,
        }
        refresh_token = session.get("refresh_token")
        if isinstance(refresh_token, str) and refresh_token:
            payload["refresh_token"] = refresh_token
        return payload

    async def save_auth_payload(self, auth_payload: dict[str, Any]) -> None:
        await self._save_auth_payload(auth_payload)

    async def _save_auth_payload(
        self,
        auth_payload: dict[str, Any],
        *,
        expected_generation: int | None = None,
        signal: str | None | object = _AUTH_CACHE_UNSET,
    ) -> bool:
        async with self._auth_cache_lock:
            if expected_generation is not None and self._auth_generation != expected_generation:
                return False
            await self.store.save(auth_payload)
            self._set_cached_payload(auth_payload, user_validated_at=time.monotonic())
            self._auth_generation += 1
            next_generation = self._auth_generation
        if signal is _AUTH_CACHE_UNSET:
            signal = "authenticated" if self.access_token_from_payload(auth_payload) else None
        await self._finish_auth_mutation(next_generation, cast(str | None, signal))
        return True

    async def _finish_auth_mutation(self, generation: int, signal: str | None) -> None:
        async with self._auth_cache_lock:
            if self._auth_generation != generation:
                return
            if signal:
                self._emit_auth_event(signal)

    async def _clear_auth_payload(
        self, *, signal: str, expected_generation: int | None = None,
        expected_token: str | None | object = _AUTH_CACHE_UNSET,
    ) -> bool:
        async with self._auth_cache_lock:
            if expected_generation is not None and self._auth_generation != expected_generation:
                return False
            if expected_token is not _AUTH_CACHE_UNSET:
                if self._auth_payload_cache is _AUTH_CACHE_UNSET:
                    self._set_cached_payload(await self.store.load())
                payload = cast(dict[str, Any] | None, self._auth_payload_cache)
                if self.access_token_from_payload(payload) != expected_token:
                    return False
            await self.store.clear()
            self._auth_payload_cache = None
            self._auth_user_validated_at = None
            self._auth_generation += 1
            next_generation = self._auth_generation
        await self._finish_auth_mutation(next_generation, signal)
        return True

    async def clear_auth_payload(self) -> None:
        await self._clear_auth_payload(signal="logged_out")

    async def expire_auth_payload(self) -> None:
        """Clear a credential rejected by the authoritative auth service."""
        await self._clear_auth_payload(signal="session_expired")

    async def invalidate_auth_cache(self) -> None:
        async with self._auth_cache_lock:
            self._auth_payload_cache = _AUTH_CACHE_UNSET
            self._auth_user_validated_at = None
            self._auth_generation += 1

    async def reload_auth_session(self) -> None:
        """Publish externally staged credentials as one fenced auth mutation."""
        async with self._auth_cache_lock:
            payload = await self.store.load()
            self._set_cached_payload(payload)
            self._auth_generation += 1
            generation = self._auth_generation
        await self._finish_auth_mutation(
            generation, "authenticated" if self.access_token_from_payload(payload) else "logged_out",
        )

    async def _authenticated_user_snapshot(
        self,
    ) -> tuple[dict[str, Any], str, int] | None:
        """Read one authenticated identity together with its cache generation."""

        async with self._auth_cache_lock:
            if self._auth_payload_cache is _AUTH_CACHE_UNSET:
                self._set_cached_payload(await self.store.load())
            payload = cast(dict[str, Any] | None, self._auth_payload_cache)
            if not self.access_token_from_payload(payload):
                return None
            user = self._user_from_payload(payload)
            user_id = str(user.get("id") or "").strip() if user else ""
            if not user or not user_id:
                return None
            return dict(user), user_id, self._auth_generation

    async def _auth_snapshot_matches(self, user_id: str, generation: int) -> bool:
        snapshot = await self._authenticated_user_snapshot()
        return bool(snapshot is not None and snapshot[1] == user_id and snapshot[2] == generation)

    async def get_authenticated_user(self) -> dict[str, Any] | None:
        payload = await self.load_auth_payload()
        if not self.access_token_from_payload(payload):
            return None
        return self._user_from_payload(payload)

    async def capture_authenticated_account(self, *, expected_user_id: str) -> AuthenticatedAccount | None:
        validated = await self.refresh_authenticated_user()
        snapshot = await self._authenticated_user_snapshot()
        if validated is None or snapshot is None or snapshot[1] != expected_user_id or str(validated.get("id") or "") != expected_user_id:
            return None
        return AuthenticatedAccount(user_id=snapshot[1], generation=snapshot[2])

    async def authenticated_account_is_current(self, captured: AuthenticatedAccount) -> bool:
        return await self._auth_snapshot_matches(captured.user_id, captured.generation)

    @staticmethod
    def _needs_token_refresh(payload: dict[str, Any] | None) -> bool:
        if not isinstance(payload, dict) or not payload.get("refresh_token"):
            return False
        expires_at = payload.get("expires_at")
        if not isinstance(expires_at, int | float):
            return True
        return expires_at - time.time() <= ACCESS_TOKEN_REFRESH_LEEWAY_SECONDS

    async def _ensure_fresh_access_token(self) -> dict[str, Any] | None:
        """The stored payload, with its access token refreshed if it is about to expire.

        A refresh Supabase definitively refuses (spent or revoked refresh
        token, deleted user) signs the user out with ``session_expired``. An
        outage keeps the stored session so the runtime stays usable offline.
        """
        payload, _, _ = await self._validation_snapshot()
        if not self._needs_token_refresh(payload):
            return payload
        async with self._refresh_lock:
            # Another caller may have refreshed while this one waited.
            payload, generation, _ = await self._validation_snapshot()
            if not self._needs_token_refresh(payload):
                return payload
            assert payload is not None
            try:
                session = await self.supabase.refresh(str(payload["refresh_token"]))
            except SupabaseAuthError as exc:
                if exc.rejected:
                    logger.info("Supabase refused the refresh token; signing out", code=exc.code)
                    await self._clear_auth_payload(signal="session_expired", expected_generation=generation)
                    return await self.load_auth_payload()
                logger.warning("Access token refresh deferred", status=exc.status_code, error=exc.message)
                return payload
            except (*http_errors.TransportError, *http_errors.TimeoutException) as exc:
                logger.warning("Access token refresh deferred", error=str(exc))
                return payload
            refreshed = self.payload_from_session(session, user=self._user_from_payload(payload))
            # A rotated token for the same account is not a new sign-in.
            await self._save_auth_payload(refreshed, expected_generation=generation, signal=None)
            return await self.load_auth_payload()

    async def refresh_authenticated_user(self, *, force: bool = False) -> dict[str, Any] | None:
        """Refresh the access token when due, then validate it with Supabase."""
        await self._ensure_fresh_access_token()
        payload, generation, validated_at = await self._validation_snapshot()
        access_token = self.access_token_from_payload(payload)
        if not access_token:
            return None
        user = self._user_from_payload(payload)
        validation_age = (
            time.monotonic() - validated_at
            if validated_at is not None
            else None
        )
        if (
            not force
            and user is not None
            and validation_age is not None
            and validation_age < self.auth_validation_ttl_seconds
        ):
            return user

        try:
            supabase_user = await self.supabase.get_user(access_token)
        except (
            SupabaseAuthError,
            *http_errors.TransportError,
            *http_errors.TimeoutException,
        ) as exc:
            # Supabase is unreachable or erroring — this is NOT a definitive
            # "session invalid" answer (get_user() returns None only when
            # Supabase refuses the token). Keep the persisted session and serve
            # the last-known identity so the runtime stays usable offline; the
            # validation TTL means we re-check on the next call.
            logger.warning(
                "Auth validation deferred; serving cached identity",
                error=str(exc),
            )
            return await self.get_authenticated_user()
        zod_user = to_zod_user(supabase_user) if supabase_user else None
        if not zod_user or not zod_user.get("id"):
            await self._clear_auth_payload(signal="session_expired", expected_generation=generation)
            return await self.get_authenticated_user()
        payload = payload or {}
        payload["user"] = zod_user
        await self._save_auth_payload(payload, expected_generation=generation)
        return await self.get_authenticated_user()

    async def _validation_snapshot(self) -> tuple[dict[str, Any] | None, int, float | None]:
        """Capture the credential and generation together before network I/O."""
        async with self._auth_cache_lock:
            if self._auth_payload_cache is _AUTH_CACHE_UNSET:
                self._set_cached_payload(await self.store.load())
            return (
                deepcopy(cast(dict[str, Any] | None, self._auth_payload_cache)),
                self._auth_generation,
                self._auth_user_validated_at,
            )

    async def get_session_expires_at(self) -> str | int | float | None:
        payload = await self.load_auth_payload()
        expires_at = payload.get("expires_at") if isinstance(payload, dict) else None
        return expires_at if isinstance(expires_at, str | int | float) else None

    async def logout(self) -> None:
        payload, _, _ = await self._validation_snapshot()
        access_token = self.access_token_from_payload(payload)
        if access_token:
            try:
                await self.supabase.sign_out(access_token)
            except Exception:
                logger.warning("Failed to sign out of Supabase", exc_info=True)
        # Cache refresh/validation may advance the generation without replacing
        # the credential. Logout must still clear that session, while preserving
        # a different session installed by a concurrent login.
        await self._clear_auth_payload(signal="logged_out", expected_token=access_token)

    async def load_access_token(self, *, force: bool = False) -> str | None:
        if force:
            await self.load_auth_payload(force=True)
        payload = await self._ensure_fresh_access_token()
        return self.access_token_from_payload(payload)

    async def access_token_for(
        self, user_id: str | None, *, force: bool = False
    ) -> str | None:
        """The stored Zod access token, only while it belongs to ``user_id``.

        For transports that resolve the bearer per request instead of baking
        it in at agent build: a rotated token then reaches them without a
        rebuild, and after an account switch a transport built for the old
        user gets nothing rather than the new user's token. Identity and token
        come from the same stored payload, so they cannot belong to different
        sign-ins.
        """
        if not user_id:
            return None
        if force:
            await self.load_auth_payload(force=True)
        payload = await self._ensure_fresh_access_token()
        user = self._user_from_payload(payload)
        if not user or str(user.get("id") or "").strip() != user_id:
            return None
        return self.access_token_from_payload(payload)

    async def authenticated_user_id(self) -> str | None:
        """The signed-in Zod user's id (None when signed out)."""
        user = await self.get_authenticated_user()
        user_id = str(user.get("id") or "").strip() if user else ""
        return user_id or None

    async def force_refresh_access_token(self) -> str | None:
        self._emit_auth_event("refresh_started")
        # Emit a terminal refresh signal in a finally so an exception while
        # reading the store can never strand the tracker in REFRESHING (the
        # auth machine only leaves REFRESHING on REFRESH_SUCCEEDED/FAILED, so a
        # missing terminal signal would freeze the auth saga and never resume
        # held turns). A successful refresh signals REFRESH_SUCCEEDED, not
        # AUTHENTICATED, since the machine only accepts the former here (CR-001).
        token: str | None = None
        try:
            await self.invalidate_auth_cache()
            token = await self.load_access_token(force=True)
        finally:
            self._emit_auth_event("refresh_succeeded" if token else "refresh_failed")
        return token

    async def effective_identity(
        self,
        *,
        user_id: str | None = None,
        user_email: str | None = None,
    ) -> tuple[str, str | None]:
        auth_user = await self.get_authenticated_user() or {}
        effective_user_id = user_id or auth_user.get("id") or self.settings.default_user_id
        effective_user_email = (
            user_email or auth_user.get("email") or self.settings.default_user_email
        )
        return str(effective_user_id), effective_user_email

    async def _copy_user_scoped_rows(
        self,
        target_db: aiosqlite.Connection,
        user_id: str,
        *,
        source_data_dir: Path,
        target_data_dir: Path,
        migrate_unowned_memory: bool,
    ) -> dict[str, int]:
        """Delegate domain persistence to the runtime-scope migration module."""

        migrator = RuntimeScopeMigrator(
            self.db,
            source_data_dir=source_data_dir,
            target_data_dir=target_data_dir,
        )
        return await migrator.migrate_user(
            target_db,
            user_id,
            migrate_unowned_memory=migrate_unowned_memory,
        )

    async def finalize_authenticated_scope(
        self, target_user_id: str | None = None
    ) -> dict[str, Any]:
        auth_payload = await self.load_auth_payload()
        if auth_payload is None:
            raise RuntimeError("Not authenticated")

        auth_user = (
            await self.refresh_authenticated_user()
            or await self.get_authenticated_user()
            or auth_payload.get("user")
            or {}
        )
        resolved_target = target_user_id or auth_user.get("id")
        if not isinstance(resolved_target, str) or not resolved_target.strip():
            raise RuntimeError("Authenticated user is missing an id")

        resolved_target = resolved_target.strip()
        if self.settings.scope_user_id is None:
            return {
                "current_scope_user_id": self.settings.default_user_id,
                "target_user_id": resolved_target,
                "restart_required": False,
                "staged_auth": False,
                "migrated": {
                    "chats": 0,
                    "segments": 0,
                    "scratchpad_chats": 0,
                    "scratchpad_drafts": 0,
                    "global_memory_files": 0,
                    "workspace_memory_files": 0,
                    "customization_files": 0,
                },
            }

        current_scope_user_id = str(self.settings.scope_user_id or self.settings.default_user_id)
        if resolved_target == current_scope_user_id:
            return {
                "current_scope_user_id": current_scope_user_id,
                "target_user_id": resolved_target,
                "restart_required": False,
                "staged_auth": False,
                "migrated": {
                    "chats": 0,
                    "segments": 0,
                    "scratchpad_chats": 0,
                    "scratchpad_drafts": 0,
                    "global_memory_files": 0,
                    "workspace_memory_files": 0,
                    "customization_files": 0,
                },
            }

        source_data_dir = data_dir(self.settings.scope_user_id)
        target_data_dir = data_dir(resolved_target)
        from local_runtime.runtime.ownership import StorageOwner

        with StorageOwner(data_root=target_data_dir, database=target_data_dir / "zod.db") as owner:
            await stage_scoped_auth_payload(resolved_target, auth_payload, storage_owner=owner)
            target_db = await open_db(target_data_dir / "zod.db")
            try:
                migrated = await self._copy_user_scoped_rows(
                    target_db,
                    resolved_target,
                    source_data_dir=source_data_dir,
                    target_data_dir=target_data_dir,
                    # Chats and Scratchpad objects carry owner identity. Memory
                    # and customization files do not, so they can follow the first
                    # bootstrap scope into an authenticated scope but never cross
                    # accounts.
                    migrate_unowned_memory=(current_scope_user_id == self.settings.default_user_id),
                )
            finally:
                await target_db.close()

        return {
            "current_scope_user_id": current_scope_user_id,
            "target_user_id": resolved_target,
            "restart_required": True,
            "staged_auth": True,
            "migrated": migrated,
        }
