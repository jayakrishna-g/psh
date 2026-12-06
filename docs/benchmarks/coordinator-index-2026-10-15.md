# Coordinator index benchmark — 15 October 2026

The branch's SQLite FTS5 index was measured against a private snapshot
of the history from installed stable Cairnly **26.1009.2**. The installed app's
database and transcripts were opened only for reading. No stable Runtime,
authentication files, or live index were used by the benchmark.

## Corpus and environment

- 57 chats: 56 active, 1 archived; 67 JSONL segments; 597.9 MiB of source data.
- All 56 eligible chats indexed; zero pending or failed. Archived chat excluded.
- No missing segments; source file size and mtime remained unchanged during copying.
- macOS 26.5.2, ARM64, Python 3.13, SQLite 3.49.1, both FTS indexes available.
- Run on the current development machine with other desktop work present;
  background load was not controlled. Treat these as observed timings, not
  an isolated hardware comparison.
- Code baseline: the pre-rebase version of ancestor
  `249938f639d128de6df6c1924d298f93deb6769c`, whose committed `manager/index.py`
  is identical to the original baseline (`63fee53eb21b644574802970536ddadaec12c5f8`,
  retained only on a local backup branch). The measurement also included the
  then-uncommitted transcript projection changes. Measured `manager/index.py`
  SHA-256: `a6071c0c1f82d2231f025d9d2aa5094fc5863d3545c6aec7c4d74bd6a63bd11c`.
- These timings predate the shared `Fts5Index` refactor; that refactor was
  verified with regression and compatibility tests, without rerunning this benchmark.
- The measured projection excludes tool results. It contains 5,547 chunks
  with 18.8 MiB of text, including catalog rows. Index: **70.6 MiB** after WAL checkpoint.
- Peak RSS of the entire Python benchmark process: **366.4 MiB**, including
  Runtime imports, ORM, JSON parsing and SQLite. This is not index-only memory.

## Refresh cost

| Operation | Samples | Median wall time | p95 | Median CPU time | History reads |
| --- | ---: | ---: | ---: | ---: | ---: |
| Build a new index | 1 | 33.12 s | — | 14.94 s | 56 |
| Refresh unchanged history | 5 | 332 ms | 591 ms | 104 ms | 0 |
| Refresh after one appended user turn | 1 | 718 ms | — | 156 ms | 1 |

“New index” means a fresh derived SQLite database, **not cold filesystem
caches**: copying the source files warmed the OS cache. The single-change
measurement appended a synthetic turn only to the private snapshot. Final
storage totals above include that turn. A single run does not establish a
latency distribution.

## Search cost

Each value below includes the real index service's ownership checks, revision
checks and result validation, not just a raw SQLite query. Coordinator queries
return up to 10 excerpts; palette queries return up to 20 chats. Each production
path ran ten times. Literal comparison used the same Coordinator search with
FTS disabled, five times. Search reread **zero transcripts** in every case.

| Query | Coordinator median / p95 | Palette median / p95 | Literal Coordinator median | Result counts (Coordinator / palette) |
| --- | ---: | ---: | ---: | ---: |
| `runtime` | 145 / 427 ms | 229 / 375 ms | 251 ms | 10 / 20 |
| `workspace archive` (AND terms) | 49 / 78 ms | 32 / 117 ms | 280 ms | 10 / 5 |
| `cancelled` | 49 / 89 ms | 45 / 342 ms | 248 ms | 10 / 5 |
| `ci` | 375 / 1,064 ms | 103 / 189 ms | 661 ms | 10 / 2 |
| `测试` | 67 / 132 ms | 37 / 54 ms | 336 ms | 0 / 0 |
| `的` | 396 / 992 ms | 70 / 111 ms | 1,116 ms | 10 / 2 |
| Absent long term | 26 / 69 ms | 39 / 67 ms | 318 ms | 0 / 0 |

Three-or-more-character terms use the FTS5 trigram index. Short CJK terms use
a separate FTS5 character/bigram index. Short Latin-only Coordinator queries
such as `ci` use the literal fallback; the palette searches catalog fields only
for those queries to avoid scanning transcripts on every keystroke. Their
result sets and timings are therefore not interchangeable. Timing variation
between the two `ci` runs is not an FTS acceleration. `测试` had no hits, so
that sample does not demonstrate positive two-character CJK retrieval.

## Assessment

Incremental behavior works on this corpus: unchanged histories are not parsed
again, and only one changed chat is read on refresh. The index occupies about
12% of the complete JSONL corpus; this ratio also reflects exclusion of tool
output and archived content, so it is not a pure compression ratio.

Common English and multi-term searches were usually below 230 ms, but short
queries and high-match queries reached roughly one second. The next useful
optimization target is profiling candidate validation and literal short-term
search, rather than replacing FTS5 without evidence. These measurements do not
establish scaling to thousands of chats, Windows behavior, cold-disk startup,
concurrent streaming load, HTTP latency, or UI rendering latency.

## Method

1. Open the stable database with SQLite `mode=ro`; use SQLite backup to capture
   committed WAL data into a private temporary database.
2. Copy only the database-listed JSONL segments. Check each original's size and
   mtime before and after copying. Restrict copied transcript permissions.
3. Remove inherited `CAIRNLY_*` variables, point all data/runtime/log paths to the
   temporary directory, and instantiate the production `MessageStore`,
   `WorkspaceStore`, `ManagerService` and `ChatContextIndex` against the copy.
   No Runtime server or background scheduler starts. Enable Coordinator only
   in the copied settings; refresh explicitly.
4. Count `read_ui_history` calls and measure each awaited service operation
   with `perf_counter` and `process_time`. Compute p95 with nearest rank.
5. Run initial refresh, five unchanged refreshes, each query above, and one
   single-chat refresh. Checkpoint the derived DB and record its size.

Only aggregate results are retained in
[coordinator-index-2026-10-15.json](coordinator-index-2026-10-15.json).
No chat titles, user IDs, transcript text, or database snapshots are included.
