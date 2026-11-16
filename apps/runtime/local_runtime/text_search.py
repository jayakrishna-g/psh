"""SQLite FTS5 indexing shared by memory, transcript and cross-chat searches.

The same backend supports transient rows and persistent contentless indexes.
Callers own connections, transactions, document selection and access checks.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Callable, Iterable, Iterator, Sequence
from contextlib import closing
from dataclasses import dataclass

_TABLE = "ranked_search"


@dataclass(frozen=True)
class Fts5Index:
    """FTS storage, synchronization and ranking, independent of its lifetime.

    Table/column definitions and SQL expressions come from Runtime code.
    Search terms are always escaped literals passed as bound parameters.
    """

    table: str
    columns: Sequence[str]
    tokenizer: str = "unicode61 remove_diacritics 2"

    @property
    def _names(self) -> tuple[str, ...]:
        return tuple(column.split()[0] for column in self.columns)

    def create(
        self, connection: sqlite3.Connection, *, source: str | None = None,
        source_rowid: str = "id", expressions: Sequence[str] | None = None,
    ) -> None:
        """Create a fresh index without committing the caller's transaction.

        A source table keeps the FTS index contentless and synchronized by
        triggers, including existing rows. Expression templates use {row} for
        the source alias, so deletes replay exactly the text that was indexed.
        """
        content = ", content=''" if source is not None else ""
        tokenizer = self.tokenizer.replace("'", "''")
        connection.execute(
            f"CREATE VIRTUAL TABLE {self.table} USING fts5("
            f"{', '.join(self.columns)}{content}, tokenize='{tokenizer}')"
        )
        if source is None:
            return
        expressions = expressions if expressions is not None else tuple("{row}." + name for name in self._names)
        columns = ", ".join(self._names)
        insert = f"INSERT INTO {self.table}(rowid, {columns})"
        delete = f"INSERT INTO {self.table}({self.table}, rowid, {columns})"

        def values(row: str) -> str:
            return ", ".join([f"{row}.{source_rowid}", *(expression.format(row=row) for expression in expressions)])

        add = f"{insert} VALUES({values('new')});"
        remove = f"{delete} VALUES('delete', {values('old')});"
        for event, statements in (("insert", add), ("delete", remove), ("update", remove + add)):
            name = f"{self.table}_{event}"
            connection.execute(f"DROP TRIGGER IF EXISTS {name}")
            connection.execute(f"CREATE TRIGGER {name} AFTER {event} ON {source} BEGIN {statements} END")
        connection.execute(f"{insert} SELECT {values('indexed')} FROM {source} AS indexed")

    def insert(self, connection: sqlite3.Connection, rows: Iterable[Sequence[str]]) -> None:
        connection.executemany(
            f"INSERT INTO {self.table}({', '.join(self._names)}) VALUES ({', '.join('?' for _ in self.columns)})",
            rows,
        )

    def match(self, terms: Sequence[str], *, match_all: bool = False) -> tuple[str, str]:
        operator = " AND " if match_all else " OR "
        query = operator.join('"' + term.replace('"', '""') + '"' for term in terms)
        return f"{self.table} MATCH ?", query

    def rank(self, weights: Sequence[float] = ()) -> str:
        arguments = ", " + ", ".join(str(float(weight)) for weight in weights) if weights else ""
        return f"bm25({self.table}{arguments})"


def search_terms(query: str, *, max_chars: int, max_terms: int) -> tuple[str, ...]:
    """The query's distinct words, case-folded, in order."""
    if len(query) > max_chars:
        raise ValueError(f"search query is limited to {max_chars} characters")
    terms = tuple(dict.fromkeys(word.casefold() for word in query.split()))
    if not terms:
        raise ValueError("search query must not be empty")
    if len(terms) > max_terms:
        raise ValueError(f"search query is limited to {max_terms} unique terms")
    return terms


def bm25_rank(
    columns: Sequence[str],
    rows: Iterable[Sequence[str]],
    terms: Sequence[str],
    *,
    weights: Sequence[float],
    interrupted: Callable[[], bool] | None = None,
) -> list[tuple[int, float]] | None:
    """``(row index, score)`` for every row matching a term, best first.

    ``columns`` are FTS5 column definitions, such as ``"scope UNINDEXED"``;
    ``weights`` give each column's BM25 weight. A higher score is a better
    match; ties keep row order. Returns ``None`` when FTS5 is unavailable.
    Cancellation/deadlines raise TimeoutError rather than starting a fallback scan.
    """
    index = Fts5Index(_TABLE, columns)

    def check() -> None:
        if interrupted is not None and interrupted():
            raise TimeoutError("FTS ranking interrupted")

    def checked_rows() -> Iterator[Sequence[str]]:
        for row in rows:
            check()
            yield row

    try:
        check()
        with closing(sqlite3.connect(":memory:")) as connection:
            if interrupted is not None:
                connection.set_progress_handler(interrupted, 100)
            index.create(connection)
            index.insert(connection, checked_rows())
            predicate, query = index.match(terms)
            ranked = connection.execute(
                f"SELECT rowid, {index.rank(weights)} AS rank "
                f"FROM {index.table} WHERE {predicate} ORDER BY rank ASC, rowid ASC", (query,),
            ).fetchall()
    except sqlite3.Error:
        check()
        return None
    check()
    return [(row_id - 1, -float(rank)) for row_id, rank in ranked]
