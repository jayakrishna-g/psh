"""Shared FTS ranking preserves cancellation and persistent discovery."""

from __future__ import annotations

import sqlite3
from contextlib import closing
from threading import Event

import pytest
from local_runtime import text_search


def test_unavailable_fts_keeps_the_memory_and_transcript_fallback_contract(monkeypatch):
    connect = sqlite3.connect

    class WithoutFts(sqlite3.Connection):
        def execute(self, sql, *args, **kwargs):
            if sql.startswith("CREATE VIRTUAL TABLE"):
                raise sqlite3.OperationalError("no such module: fts5")
            return super().execute(sql, *args, **kwargs)

    monkeypatch.setattr(sqlite3, "connect", lambda *args, **kwargs: connect(*args, **kwargs, factory=WithoutFts))
    assert text_search.bm25_rank(("body",), [("zebra",)], ("zebra",), weights=(1.0,)) is None


def test_cancelled_ranking_does_not_fall_back_to_another_full_scan():
    with pytest.raises(TimeoutError, match="interrupted"):
        text_search.bm25_rank(
            ("body",), [("zebra " * 100,)] * 100, ("zebra",),
            weights=(1.0,), interrupted=lambda: True,
        )


def test_cancellation_stops_consuming_rows_mid_index():
    cancelled = Event()
    consumed = []

    def rows():
        for number in range(100):
            consumed.append(number)
            if number == 3:
                cancelled.set()
            yield ("zebra",)

    with pytest.raises(TimeoutError, match="interrupted"):
        text_search.bm25_rank(("body",), rows(), ("zebra",), weights=(1.0,), interrupted=cancelled.is_set)
    assert len(consumed) < 100


def test_sqlite_progress_cancellation_is_not_an_unavailable_index():
    calls = 0

    def interrupted():
        nonlocal calls
        calls += 1
        return calls > 20

    with pytest.raises(TimeoutError, match="interrupted"):
        text_search.bm25_rank(
            ("body",), [("zebra " * 500,)] * 100,
            ("zebra",), weights=(1.0,), interrupted=interrupted,
        )


def test_normal_ranking_remains_weighted_and_literals_are_escaped():
    ranked = text_search.bm25_rank(
        ("conversation", "tool"), [("zebra", ""), ("", "zebra"), ("unrelated", "")],
        ("zebra",), weights=(1.0, 0.3),
    )
    assert [row for row, _ in ranked] == [0, 1]
    ranked = text_search.bm25_rank(("body",), [('release OR draft',), ('other',)],
                                 ('"release" OR draft',), weights=(1.0,))
    assert [row for row, _ in ranked] == [0]


def hits(connection, index, terms, *, match_all=False, weights=()):
    predicate, query = index.match(terms, match_all=match_all)
    return [row[0] for row in connection.execute(
        f"SELECT rowid, {index.rank(weights)} AS score FROM {index.table} "
        f"WHERE {predicate} ORDER BY score, rowid", (query,),
    )]


@pytest.mark.parametrize("persistent", [False, True])
def test_weighted_ranking_excludes_unindexed_metadata_on_either_storage(persistent, tmp_path):
    with closing(sqlite3.connect(tmp_path / "search.db" if persistent else ":memory:")) as connection:
        index = text_search.Fts5Index("ranked", ("scope UNINDEXED", "conversation", "tool"))
        index.create(connection)
        index.insert(connection, [
            ("hidden", "port 8123", ""),
            ("hidden", "", "port 8123"),
            ("port", "", ""),
        ])
        assert hits(connection, index, ["port"], weights=(0.0, 1.0, 0.3)) == [1, 2]


@pytest.mark.parametrize(("terms", "match_all", "expected"), [
    (["OR"], False, {4, 6}),
    (['"release" OR draft'], False, {4}),
    (["zebra", "narwhal"], False, {1, 2, 3}),
    (["zebra", "narwhal"], True, {3}),
])
def test_query_words_are_literals_with_explicit_any_or_all_matching(terms, match_all, expected):
    with closing(sqlite3.connect(":memory:")) as connection:
        index = text_search.Fts5Index("words", ("body",))
        index.create(connection)
        index.insert(connection, [(text,) for text in [
            "zebra", "narwhal", "zebra narwhal", "release OR draft", "other", "OR",
        ]])
        assert set(hits(connection, index, terms, match_all=match_all)) == expected


def test_contentless_index_backfills_and_tracks_changes_across_reopen(tmp_path):
    path = tmp_path / "persistent.db"
    index = text_search.Fts5Index("discovery", ("body",), tokenizer="trigram")
    with closing(sqlite3.connect(path)) as connection, connection:
        connection.create_function("fold", 1, str.casefold, deterministic=True)
        connection.execute("CREATE TABLE documents(id INTEGER PRIMARY KEY, body TEXT)")
        connection.execute("INSERT INTO documents VALUES(7, 'Straße migrations 数据迁移')")
        index.create(connection, source="documents", expressions=("fold({row}.body)",))
        assert hits(connection, index, ["strasse", "igrat"], match_all=True) == [7]
        assert connection.execute("SELECT body FROM discovery").fetchone() == (None,), "No duplicate stored text"

    with closing(sqlite3.connect(path)) as connection:
        connection.create_function("fold", 1, str.casefold, deterministic=True)
        assert hits(connection, index, ["igrat"]) == [7], "Opening does not rebuild the index"
        with connection:
            connection.execute("UPDATE documents SET body='okapi deployment' WHERE id=7")
        assert hits(connection, index, ["strasse"]) == []
        assert hits(connection, index, ["okapi"]) == [7]
        with pytest.raises(RuntimeError, match="rollback"), connection:
            connection.execute("UPDATE documents SET body='discarded' WHERE id=7")
            raise RuntimeError("rollback")
        assert hits(connection, index, ["discarded"]) == []
        assert hits(connection, index, ["okapi"]) == [7]
        with connection:
            connection.execute("INSERT INTO documents VALUES(8, 'okapi replacement')")
            connection.execute("DELETE FROM documents WHERE id=7")
        assert hits(connection, index, ["okapi"]) == [8]


def test_index_creation_keeps_the_callers_transaction_atomic():
    with closing(sqlite3.connect(":memory:")) as connection:
        connection.execute("CREATE TABLE documents(id INTEGER PRIMARY KEY, body TEXT)")
        connection.execute("BEGIN IMMEDIATE")
        index = text_search.Fts5Index("discovery", ("body",))
        index.create(connection, source="documents")
        connection.rollback()
        assert not connection.execute("SELECT name FROM sqlite_master WHERE name LIKE 'discovery%'").fetchall()
        index.create(connection, source="documents")
        connection.execute("INSERT INTO documents VALUES(1, 'zebra')")
        assert hits(connection, index, ["zebra"]) == [1]
