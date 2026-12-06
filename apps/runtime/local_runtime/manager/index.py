"""Rebuildable, local chat-text projection. Never calls a model or reads projects."""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import sqlite3
from collections.abc import Callable, Iterable, Iterator, Sequence
from contextlib import closing
from pathlib import Path
from typing import TYPE_CHECKING, Any

import structlog
from sqlalchemy import func, or_, select

from local_runtime.chat.links import chat_url
from local_runtime.manager.archives import workspace_archived
from local_runtime.manager.context import MANAGER_CHAT_PREFIX, is_manager_chat_id
from local_runtime.manager.transcripts import transcript_paths
from local_runtime.persistence.chat.history_codec import load_for_ui
from local_runtime.persistence.files.confined_read import ConfinedFile, UnsafeReadError
from local_runtime.persistence.files.file_layout import segment_path
from local_runtime.persistence.sql.models import ChatModel, ChatSegmentModel, WorkspaceModel
from local_runtime.runtime.cancellation import run_blocking
from local_runtime.text_search import Fts5Index

if TYPE_CHECKING:
    from local_runtime.chat.sessions import SessionManager

type IndexChunk = tuple[str | None, int, str | None, str]

logger = structlog.get_logger(__name__)

# Readable chats the index has not reached yet, on the palette's search response.
INDEX_PENDING_HEADER = "X-Cairnly-Index-Pending"
# Unchanged transcripts are never re-read, so changing what _chunks indexes
# needs a bump too. 4: tool results left out. 5: rebuild with confined reads.
_SCHEMA_VERSION = 5
# Kana, Han and Hangul. Their words are often one or two characters, below
# trigram reach, so their 1- and 2-grams get their own index.
_CJK_RUN = re.compile("[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]+")
_FTS_UNSUPPORTED = ("no such module", "no such tokenizer", "error in tokenizer constructor")
_TEXT_INDEX = Fts5Index("chunks_fts", ("body",), tokenizer="trigram")
_CJK_INDEX = Fts5Index("grams_fts", ("grams",), tokenizer="unicode61")
# Catalog revision for a transcript that could not be indexed at that revision.
# It is retried once the transcript changes, and is never reported as pending.
_FAILED = "failed:"


def _workspace_id(chat: ChatModel) -> str:
    if chat.workspace_id is None:
        raise KeyError(f"Chat {chat.id!r} has no workspace; cannot index its transcript")
    return chat.workspace_id


def _signature(root: Path, paths: Sequence[tuple[Path, bool]], title: str | None) -> str:
    stats = []
    for path, active in paths:
        source = ConfinedFile(root, path.relative_to(root))
        stat = source.stat()
        stats.append((path.name, active, stat.st_size, stat.st_mtime_ns, stat.st_ino))
    return hashlib.sha256(json.dumps([1, title, stats], sort_keys=True).encode()).hexdigest()


def _text(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(_text(item) for item in value)
    if isinstance(value, dict):
        return "\n".join(_text(item) for key, item in value.items() if key not in {
            "image_url", "image_base64", "data", "url", "base64",
        })
    return ""


def _casefold(text: str | None) -> str:
    return (text or "").casefold()


def _cjk_grams(text: str | None) -> str:
    grams = set()
    for run in _CJK_RUN.findall(text or ""):
        grams.update(run)
        grams.update(run[index:index + 2] for index in range(len(run) - 1))
    return " ".join(sorted(grams))


def _match(terms: Sequence[str], fts: bool, *, keystroke: bool) -> tuple[str, str, list[str], str]:
    """Joins, predicates, params and rank. Unindexed terms only filter indexed candidates.

    A per-keystroke search never scans transcripts without an index: terms no
    index serves (or every term, without FTS) match catalog rows only.
    """
    literal = [term for term in terms if not fts or (len(term) < 3 and not _CJK_RUN.fullmatch(term))]
    trigram = [term for term in terms if fts and len(term) >= 3]
    grams = [term for term in terms if fts and len(term) < 3 and _CJK_RUN.fullmatch(term)]
    joins, predicates, params, rank = "", [], [], []
    for index, selected in ((_TEXT_INDEX, trigram), (_CJK_INDEX, grams)):
        if selected:
            joins += f" JOIN {index.table} ON {index.table}.rowid=c.id"
            predicate, query = index.match(selected, match_all=True)
            predicates.append(predicate)
            params.append(query)
            rank.append(index.rank())
    if keystroke and not trigram and not grams:
        predicates.append("c.role='catalog'")
    predicates.extend("instr(cairnly_casefold(c.body),?) > 0" for _ in literal)
    params.extend(literal)
    return joins, " AND ".join(predicates), params, " + ".join(rank) or "c.id"


def _without_tool_results(parts: Any) -> Any:
    """What a tool returned is output, not conversation; it stays out of search."""
    if not isinstance(parts, list):
        return parts
    return [part for part in parts if not (isinstance(part, dict) and part.get("type") == "tool-result")]


def _chunks(chat: ChatModel, messages: Sequence[dict[str, Any]]) -> Iterator[IndexChunk]:
    catalog = f"{chat.title or ''}\n{chat.id}\n{chat.workspace_id}"
    yield (None, 0, "catalog", catalog)
    for message in messages:
        identifier = message.get("message_id")
        if not identifier:
            continue
        body = str(message.get("content") or "") + "\n" + _text(_without_tool_results(message.get("content_parts")))
        for offset in range(0, len(body), 3800):
            yield (identifier, offset, message.get("role"), body[offset:offset + 4000])


class ChatContextIndex:
    def __init__(self, runtime: SessionManager, *, path: Path | None = None, use_fts: bool = True) -> None:
        self.runtime = runtime
        self.path = path or self.runtime.settings.resolved_data_dir / "manager" / "context.sqlite3"
        self.use_fts = use_fts
        self._fts_unsupported = False
        self._lock = asyncio.Lock()
        self._refresh_lock = asyncio.Lock()
        self._generation = 0
        self._pending_removals: set[tuple[str, str]] = set()
        self._cleanup_task: asyncio.Task | None = None
        self._task: asyncio.Task | None = None
        self._wake = asyncio.Event()
        self._closed = False
        self._paused_users: set[str] = set()
        self._refreshes: dict[asyncio.Task, str] = {}

    async def enabled(self, user_id: str) -> bool:
        """Indexing and transcript search follow the user's Space Assistant setting."""
        return (await self.runtime.manager_thread.settings(user_id)).enabled

    async def configure(self, user_id: str, *, enabled: bool) -> None:
        if enabled:
            self._paused_users.discard(user_id)
            self.request_refresh(user_id)
            return
        self._paused_users.add(user_id)
        self._generation += 1
        current = asyncio.current_task()
        tasks = [task for task, owner in self._refreshes.items() if owner == user_id and task is not current]
        for task in tasks:
            task.cancel()
        # Readers, projections and _io join their workers before cancellation
        # releases their locks. No transcript is opened after disable returns.
        await asyncio.gather(*tasks, return_exceptions=True)

    def start(self) -> None:
        """One Runtime-owned worker; it indexes only while the Coordinator is enabled."""
        if self._closed or (self._task and not self._task.done()):
            return
        self._task = asyncio.create_task(self._run(), name="chat-context-index")

    async def _run(self) -> None:
        while True:
            self._wake.clear()
            try:
                user_id, _ = await self.runtime.auth.effective_identity()
                # With the Coordinator off, nothing reads or builds the index.
                if await self.enabled(user_id):
                    # Pausing a pass must not kill the scheduler: enabling again
                    # wakes this worker even when it races a cancelled refresh.
                    try:
                        await asyncio.create_task(self.refresh(user_id))
                    except asyncio.CancelledError:
                        if (current := asyncio.current_task()) is not None and current.cancelling():
                            raise
            except (PermissionError, sqlite3.DatabaseError, OSError):
                # The index is derived state. A failed pass must not terminate
                # the worker or prevent authoritative transcript/catalog reads.
                logger.warning("Chat context index refresh unavailable")
            except Exception:
                logger.warning("Chat context index refresh failed", exc_info=True)
            try:
                await asyncio.wait_for(
                    self._wake.wait(), self.runtime.settings.chat_index_refresh_interval_seconds,
                )
            except TimeoutError:
                pass

    async def _require_identity(self, user_id: str) -> None:
        current_user, _ = await self.runtime.auth.effective_identity()
        if current_user != user_id:
            raise PermissionError("Chat index belongs to a different authenticated user")

    async def _validate_chat(self, user_id: str, chat_id: str) -> ChatModel:
        await self._require_identity(user_id)
        async with self.runtime.session_factory() as session:
            chat = await session.get(ChatModel, chat_id)
        if chat is None:
            raise KeyError(chat_id)
        workspace = await self.runtime.workspace_store.get_required(chat.workspace_id)
        if (chat.user_id != user_id or chat.status != "active"
            or is_manager_chat_id(chat_id)
            or (workspace.workspace_key or "").startswith("cairnly-internal:")
            or await workspace_archived(self.runtime, user_id, workspace.id)):
            raise PermissionError("Chat is not searchable by this user")
        await self._require_identity(user_id)
        return chat

    async def _io[T](self, function: Callable[..., T], *args: Any) -> T:
        # Retain the index lock until its worker finishes, including repeated
        # cancellation from feature disable and Runtime shutdown.
        return await run_blocking(function, *args)

    def _erase(self, user_id: str, chat_id: str) -> None:
        if not self.path.exists():
            return
        connection, _ = self._connect()
        with closing(connection), connection:
            connection.execute("DELETE FROM chunks WHERE user_id=? AND chat_id=?", (user_id, chat_id))
            connection.execute("DELETE FROM catalog WHERE user_id=? AND chat_id=?", (user_id, chat_id))

    async def remove_chat(self, user_id: str, chat_id: str) -> None:
        # Archival must not hold a project's admission lock while waiting for
        # transcript parsing or a derived SQLite transaction. Search always
        # checks authoritative ownership/status before returning a hit.
        self._generation += 1
        self._pending_removals.add((user_id, chat_id))
        if not self._closed and (self._cleanup_task is None or self._cleanup_task.done()):
            self._cleanup_task = asyncio.create_task(self._clean_removed(), name="chat-index-invalidation")
        self.request_refresh(user_id)

    async def _flush_removals(self) -> None:
        async with self._lock:
            for user_id, chat_id in tuple(self._pending_removals):
                await self._io(self._erase, user_id, chat_id)
                self._pending_removals.discard((user_id, chat_id))

    async def _clean_removed(self) -> None:
        try:
            await self._flush_removals()
        except Exception:
            logger.warning("Chat index invalidation deferred", exc_info=True)

    def _connect(self) -> tuple[sqlite3.Connection, bool]:
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        connection = sqlite3.connect(self.path, timeout=5)
        try:
            self.path.chmod(0o600)
            connection.row_factory = sqlite3.Row
            # FTS triggers derive their text with these on every connection.
            # Contentless deletes replay them, so changing either one requires
            # a _SCHEMA_VERSION bump.
            connection.create_function("cairnly_casefold", 1, _casefold, deterministic=True)
            connection.create_function("cairnly_cjk_grams", 1, _cjk_grams, deterministic=True)
            connection.execute("PRAGMA journal_mode=WAL")
            if connection.execute("PRAGMA user_version").fetchone()[0] != _SCHEMA_VERSION:
                connection.execute("BEGIN IMMEDIATE")
                if connection.execute("PRAGMA user_version").fetchone()[0] != _SCHEMA_VERSION:
                    # This database is derived. Rebuild the previous projection
                    # without touching authoritative chat history.
                    for name in ("chunks_insert", "chunks_delete"):
                        connection.execute(f"DROP TRIGGER IF EXISTS {name}")
                    for name in ("chunks_fts", "grams_fts", "chunks", "catalog"):
                        connection.execute(f"DROP TABLE IF EXISTS {name}")
                    connection.execute("CREATE TABLE catalog (user_id TEXT, chat_id TEXT, workspace_id TEXT, revision TEXT, PRIMARY KEY(user_id,chat_id))")
                    connection.execute("CREATE TABLE chunks (id INTEGER PRIMARY KEY, user_id TEXT, chat_id TEXT, message_id TEXT, offset INTEGER, role TEXT, body TEXT)")
                    connection.execute("CREATE INDEX chunks_owner ON chunks(user_id,chat_id)")
                    connection.execute(f"PRAGMA user_version={_SCHEMA_VERSION}")
                connection.commit()
            fts = self._ensure_fts(connection)
            connection.commit()
            return connection, fts
        except BaseException:
            connection.close()
            raise

    def _ensure_fts(self, connection: sqlite3.Connection) -> bool:
        if not self.use_fts or self._fts_unsupported:
            return False
        present = "SELECT count(*) FROM sqlite_master WHERE name IN ('chunks_fts','grams_fts')"
        if connection.execute(present).fetchone()[0] == 2:
            return True
        # Never wait on a refresh's write lock from a search: use the literal
        # path this once and create the index on a later connection.
        connection.execute("PRAGMA busy_timeout=0")
        try:
            connection.execute("BEGIN IMMEDIATE")
        except sqlite3.OperationalError:
            return False
        finally:
            connection.execute("PRAGMA busy_timeout=5000")
        try:
            if connection.execute(present).fetchone()[0] != 2:
                for name in ("chunks_insert", "chunks_delete"):
                    connection.execute(f"DROP TRIGGER IF EXISTS {name}")
                for name in ("chunks_fts", "grams_fts"):
                    connection.execute(f"DROP TABLE IF EXISTS {name}")
                _TEXT_INDEX.create(connection, source="chunks", expressions=("cairnly_casefold({row}.body)",))
                _CJK_INDEX.create(connection, source="chunks", expressions=("cairnly_cjk_grams({row}.body)",))
            connection.commit()
        except sqlite3.OperationalError as error:
            connection.rollback()
            if not any(reason in str(error).lower() for reason in _FTS_UNSUPPORTED):
                raise
            self._fts_unsupported = True
            return False
        return True

    async def _readable(
        self, user_id: str, workspace_ids: Sequence[str] | None = None, *,
        title: str | None = None, ids: Sequence[str] | None = None, limit: int | None = None,
    ) -> Sequence[ChatModel]:
        """Visible chats, newest first. ``title``/``ids``/``limit`` narrow the
        read in SQL so a palette keystroke does not load the whole catalog."""
        await self._require_identity(user_id)
        archived = await self.runtime.manager_thread.archived_workspace_ids(user_id)
        async with self.runtime.session_factory() as session:
            statement = select(ChatModel).join(WorkspaceModel).where(
                ChatModel.user_id == user_id, ChatModel.status == "active",
                ChatModel.workspace_id.not_in(archived),
                ~ChatModel.id.startswith(MANAGER_CHAT_PREFIX, autoescape=True),
                or_(WorkspaceModel.workspace_key.is_(None), ~WorkspaceModel.workspace_key.startswith("cairnly-internal:")),
            ).order_by(ChatModel.updated_at.desc(), ChatModel.id)
            if workspace_ids is not None:
                statement = statement.where(ChatModel.workspace_id.in_(workspace_ids))
            if title is not None:
                statement = statement.where(func.coalesce(ChatModel.title, "").icontains(title, autoescape=True))
            if ids is not None:
                statement = statement.where(ChatModel.id.in_(ids))
            if limit is not None:
                statement = statement.limit(limit)
            chats = (await session.scalars(statement)).all()
        await self._require_identity(user_id)
        return chats

    async def revision(self, chat: ChatModel) -> str:
        workspace_id = _workspace_id(chat)
        segments = await self.runtime.message_store.list_segments(chat_id=chat.id)
        root = self.runtime.settings.resolved_data_dir
        paths = [(segment_path(root, workspace_id, chat.id, int(row.seq)), bool(row.is_active)) for row in segments]
        return await run_blocking(_signature, root, paths, chat.title)

    async def _current_revisions(self, chats: Iterable[ChatModel]) -> dict[str, str]:
        by_id = {chat.id: chat for chat in chats if chat.workspace_id is not None}
        root = self.runtime.settings.resolved_data_dir
        paths = {chat_id: [] for chat_id in by_id}
        async with self.runtime.session_factory() as session:
            ids = list(by_id)
            # Keep below SQLite's older parameter limit on native clients.
            for offset in range(0, len(ids), 900):
                rows = (await session.scalars(select(ChatSegmentModel).where(
                    ChatSegmentModel.chat_id.in_(ids[offset:offset + 900]),
                ).order_by(ChatSegmentModel.chat_id, ChatSegmentModel.seq))).all()
                for row in rows:
                    chat = by_id[row.chat_id]
                    paths[chat.id].append((segment_path(root, _workspace_id(chat), chat.id, int(row.seq)), bool(row.is_active)))

        def signatures() -> dict[str, str]:
            result = {}
            for chat_id, source in paths.items():
                try:
                    result[chat_id] = _signature(root, source, by_id[chat_id].title)
                except (OSError, KeyError, UnsafeReadError):
                    continue
            return result

        return await run_blocking(signatures)

    def _catalog(self, user_id: str, allowed: Iterable[str], prune: bool = True) -> dict[str, str]:
        connection, _ = self._connect()
        with closing(connection), connection:
            if prune:
                connection.execute("CREATE TEMP TABLE readable(chat_id TEXT PRIMARY KEY)")
                connection.executemany("INSERT INTO readable VALUES(?)", [(chat_id,) for chat_id in allowed])
                connection.execute("DELETE FROM chunks WHERE user_id=? AND chat_id NOT IN (SELECT chat_id FROM readable)", (user_id,))
                connection.execute("DELETE FROM catalog WHERE user_id=? AND chat_id NOT IN (SELECT chat_id FROM readable)", (user_id,))
            return dict(connection.execute("SELECT chat_id,revision FROM catalog WHERE user_id=?", (user_id,)))

    def _replace(self, user_id: str, chat: ChatModel, revision: str | None, records: Iterable[IndexChunk]) -> None:
        connection, _ = self._connect()
        with closing(connection), connection:
            connection.execute("DELETE FROM chunks WHERE user_id=? AND chat_id=?", (user_id, chat.id))
            connection.execute("DELETE FROM catalog WHERE user_id=? AND chat_id=?", (user_id, chat.id))
            if revision is not None:
                connection.executemany("INSERT INTO chunks(user_id,chat_id,message_id,offset,role,body) VALUES(?,?,?,?,?,?)", (
                    (user_id, chat.id, identifier, offset, role, body)
                    for identifier, offset, role, body in records
                ))
                connection.execute("INSERT INTO catalog VALUES(?,?,?,?)", (user_id, chat.id, chat.workspace_id, revision))

    async def refresh(self, user_id: str, *, budget: int | None = None) -> dict[str, int]:
        task = asyncio.current_task()
        assert task is not None
        self._refreshes[task] = user_id
        try:
            return await self._refresh(user_id, budget=budget)
        finally:
            self._refreshes.pop(task, None)

    async def _refresh(self, user_id: str, *, budget: int | None) -> dict[str, int]:
        async with self._refresh_lock:
            await self._require_identity(user_id)
            if user_id in self._paused_users or not await self.enabled(user_id):
                return {"total_chats": 0, "indexed_chats": 0, "pending_chats": 0, "failed_chats": 0}
            await self._flush_removals()
            chats = await self._readable(user_id)
            async with self._lock:
                indexed = await self._io(self._catalog, user_id, [chat.id for chat in chats])
            ready = 0
            processed = 0
            failures = 0
            for chat in chats:
                if user_id in self._paused_users:
                    break
                generation = self._generation
                revision = None
                try:
                    revision = await self.revision(chat)
                    if indexed.get(chat.id) == revision:
                        ready += 1
                        continue
                    if indexed.get(chat.id) == _FAILED + revision:
                        failures += 1
                        continue
                    if budget is not None and processed >= budget:
                        continue
                    processed += 1
                    await self._validate_chat(user_id, chat.id)
                    if user_id in self._paused_users:
                        break
                    lines = await self.runtime.message_store.read_ui_history(
                        workspace_id=_workspace_id(chat), chat_id=chat.id, confined=True,
                    )
                    messages = await run_blocking(load_for_ui, lines, chat_id=chat.id)
                    if await self.revision(chat) != revision:
                        # Never certify a transcript that changed while reading.
                        continue
                    async with self._lock:
                        if generation != self._generation:
                            continue
                        await self._validate_chat(user_id, chat.id)
                        if user_id in self._paused_users:
                            break
                        await self._io(self._replace, user_id, chat, revision, _chunks(chat, messages))
                        if generation == self._generation:
                            ready += 1
                except (FileNotFoundError, KeyError, PermissionError, ValueError) as error:
                    failures += 1
                    # An unreadable transcript is recorded at its revision so it
                    # is retried only after it changes, not on every pass.
                    failed = (_FAILED + revision if revision is not None
                              and isinstance(error, FileNotFoundError | ValueError) else None)
                    async with self._lock:
                        if generation == self._generation:
                            await self._io(self._replace, user_id, chat, failed, [])
            return {"total_chats": len(chats), "indexed_chats": ready,
                    "pending_chats": max(0, len(chats) - ready - failures), "failed_chats": failures}

    def request_refresh(self, user_id: str) -> None:
        # Resolve the current identity in the worker, including after login.
        # Requests coalesce even when a refresh is already in progress.
        self.start()
        self._wake.set()

    async def close(self) -> None:
        self._closed = True
        tasks = [task for task in (self._task, self._cleanup_task) if task is not None]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._task = None
        self._cleanup_task = None

    def _search(self, user_id: str, terms: Sequence[str], allowed: Iterable[str], limit: int) -> tuple[list[dict[str, Any]], str]:
        connection, fts = self._connect()
        with closing(connection):
            connection.execute("CREATE TEMP TABLE readable(chat_id TEXT PRIMARY KEY)")
            connection.executemany("INSERT INTO readable VALUES(?)", [(chat_id,) for chat_id in allowed])
            joins, predicates, params, rank = _match(terms, fts, keystroke=False)
            rows = connection.execute(
                "SELECT c.*,cat.revision FROM chunks c JOIN catalog cat ON cat.user_id=c.user_id AND cat.chat_id=c.chat_id"
                " JOIN readable r ON r.chat_id=c.chat_id" + joins + " WHERE c.user_id=? AND " + predicates
                + f" ORDER BY {rank}, c.id LIMIT ?", (user_id, *params, limit),
            ).fetchall()
            return [dict(row) for row in rows], "fts5" if fts else "literal"

    @staticmethod
    def _terms(query: str) -> list[str]:
        if not query.strip() or len(query) > 300:
            raise ValueError("Search requires a query of 1 to 300 characters")
        terms = re.findall(r"[^\W_]+", query.casefold())[:20]
        if not terms:
            raise ValueError("Search needs at least one word")
        return terms

    async def _coverage(self, user_id: str, readable: dict[str, ChatModel]) -> tuple[dict[str, int], dict[str, ChatModel]]:
        indexed = await asyncio.to_thread(self._catalog, user_id, readable, False)
        revisions = await self._current_revisions(readable.values())
        fresh = {chat_id: chat for chat_id, chat in readable.items()
                 if chat_id in revisions and indexed.get(chat_id) == revisions[chat_id]}
        failed = sum(chat_id not in revisions or indexed.get(chat_id) == _FAILED + revisions[chat_id]
                     for chat_id in readable)
        coverage = {"total_chats": len(readable), "indexed_chats": len(fresh),
                    "pending_chats": len(readable) - len(fresh) - failed, "failed_chats": failed}
        if coverage["pending_chats"]:
            self.request_refresh(user_id)
        return coverage, fresh

    async def search(self, user_id: str, query: str, *, limit: int = 10) -> dict[str, Any]:
        await self._require_identity(user_id)
        if not query.strip() or len(query) > 300 or not 1 <= limit <= 20:
            raise ValueError("Search requires a query of 1 to 300 characters and limit 1 to 20")
        terms = self._terms(query)
        try:
            readable = {chat.id: chat for chat in await self._readable(user_id)}
            coverage, fresh = await self._coverage(user_id, readable)
            rows, backend = await asyncio.to_thread(self._search, user_id, terms, fresh, limit * 3)
        except (sqlite3.DatabaseError, OSError):
            self.request_refresh(user_id)
            chats = await self._readable(user_id)
            return {"matches": [], "coverage": {"total_chats": len(chats), "indexed_chats": 0, "pending_chats": len(chats), "backend": "unavailable"}, "error": "Context index unavailable. Use the catalog and direct transcript reads."}
        matches = []
        paths = {}
        for row in rows:
            chat = readable.get(row["chat_id"])
            if chat is None:
                continue
            try:
                workspace_id = _workspace_id(chat)
                await self._validate_chat(user_id, chat.id)
                if row["revision"] != await self.revision(chat):
                    continue
            except (PermissionError, KeyError, FileNotFoundError, UnsafeReadError):
                continue
            if chat.id not in paths:
                paths[chat.id] = await transcript_paths(self.runtime, workspace_id, chat.id)
            body = row["body"]
            position = next((body.casefold().find(term) for term in terms if term in body.casefold()), 0)
            start = max(0, position - 200)
            matches.append({
                "chat_id": chat.id, "workspace_id": chat.workspace_id, "title": chat.title,
                "chat_url": chat_url(workspace_id, chat.id),
                "message_id": row["message_id"], "source_kind": "message" if row["message_id"] else "catalog",
                "source_revision": row["revision"], "offset": row["offset"] + start,
                "excerpt": body[start:start + 1200], "excerpt_truncated": len(body) > 1200,
                "transcript_paths": paths[chat.id],
            })
            if len(matches) >= limit:
                break
        await self._require_identity(user_id)
        return {"matches": matches, "coverage": {**coverage, "backend": backend}}

    def _matching_ids(self, user_id: str, terms: Sequence[str], allowed: Iterable[str]) -> dict[str, str]:
        connection, fts = self._connect()
        with closing(connection):
            connection.execute("CREATE TEMP TABLE readable(chat_id TEXT PRIMARY KEY)")
            connection.executemany("INSERT INTO readable VALUES(?)", [(chat_id,) for chat_id in allowed])
            joins, predicates, params, _ = _match(terms, fts, keystroke=True)
            rows = connection.execute(
                "SELECT DISTINCT c.chat_id,cat.revision FROM chunks c JOIN catalog cat ON cat.user_id=c.user_id AND cat.chat_id=c.chat_id"
                " JOIN readable r ON r.chat_id=c.chat_id" + joins + " WHERE c.user_id=? AND " + predicates, (user_id, *params),
            )
            return {row[0]: row[1] for row in rows}

    async def search_chat_ids(
        self, user_id: str, query: str, *, workspace_ids: Sequence[str] | None = None, limit: int = 20,
    ) -> list[str]:
        ids, _ = await self.search_chat_page(user_id, query, workspace_ids=workspace_ids, limit=limit)
        return ids

    async def search_chat_page(
        self, user_id: str, query: str, *, workspace_ids: Sequence[str] | None = None, limit: int = 20,
    ) -> tuple[list[str], int]:
        """Existing chat search: current titles plus indexed transcripts.

        Also returns how many readable chats the index has not caught up with
        (new or changed since indexing, excluding ones that cannot be indexed).
        With the Coordinator off there is no index: titles only, nothing pending.
        """
        if not 1 <= limit <= 100:
            raise ValueError("Chat search requires limit 1 to 100")
        if not query.strip():
            return [chat.id for chat in await self._readable(user_id, workspace_ids, limit=limit)], 0
        # Ordinary title search does not depend on FTS or its bounded tool-query
        # contract: one bounded SQL read, like chat search before the index.
        if len(query) > 300 or not await self.enabled(user_id):
            return [chat.id for chat in await self._readable(user_id, workspace_ids, title=query, limit=limit)], 0
        chats = await self._readable(user_id, workspace_ids)
        readable = {chat.id: chat for chat in chats}
        terms = re.findall(r"[^\W_]+", query.casefold())[:20]
        matched = {}
        pending = 0
        try:
            coverage, fresh = await self._coverage(user_id, readable)
            pending = coverage["pending_chats"]
            if terms:
                matched = await asyncio.to_thread(self._matching_ids, user_id, terms, fresh)
        except (sqlite3.DatabaseError, OSError):
            # Polling cannot repair a broken index; the background job retries.
            self.request_refresh(user_id)
        # Revalidate candidates' catalog rows and content revisions in batches
        # after the derived query; per-result lookups made every keystroke N+1,
        # and re-reading the whole catalog made it scale with every chat.
        folded = query.casefold()
        candidates = [chat.id for chat in chats if chat.id in matched or folded in (chat.title or "").casefold()]
        result = []
        for offset in range(0, len(candidates), 100):
            batch = candidates[offset:offset + 100]
            current = {chat.id: chat for chat in await self._readable(user_id, workspace_ids, ids=batch)}
            stale = [current[chat_id] for chat_id in batch if chat_id in current and chat_id in matched]
            revisions = await self._current_revisions(stale) if stale else {}
            for chat_id in batch:
                if (chat := current.get(chat_id)) is None:
                    continue
                if folded not in (chat.title or "").casefold() and (
                    chat_id not in matched or matched[chat_id] != revisions.get(chat_id)
                ):
                    continue
                result.append(chat_id)
                if len(result) >= limit:
                    break
            if len(result) >= limit:
                break
        await self._require_identity(user_id)
        return result, pending
