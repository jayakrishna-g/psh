# Coordinator index verification — 16 October 2026

The shared `Fts5Index` implementation was measured against a private snapshot
of stable Cairnly **26.1009.2** history. This refreshes the
[15 October measurement](coordinator-index-2026-10-15.md), which predates the
shared-index refactor. The corpus and machine load differ between runs; these
numbers do not establish a speedup or regression.

## Source and isolation

- Code: `99fc49ecfd7b377c06d77477ea38b2dc271f7309`. The uncommitted action/UI
  fixes under verification do not change the measured indexing implementation.
- `manager/index.py` SHA-256:
  `3f7ac35923f0122b545bbe8483b528f6fa6fa4f0be0121fdddb7f00fa01a33b5`.
- `text_search.py` SHA-256:
  `82b269dd01fb382d5693e152023b4647bbb1b496f9d39d656bc7e9f656492d46`.
- macOS 26.5.2 ARM64, Python 3.13, SQLite 3.49.1.
- Production Desktop build and broad test suites ran concurrently. Wall times
  include substantial scheduling/I/O contention; CPU time is shown separately.
- The stable database was opened read-only and backed up to a private directory.
  Only database-listed transcripts were copied. Source sizes and mtimes were
  checked during copying; no missing or changing segments were observed.
- No stable Runtime, authentication files, or live index was used or modified.
  Production stores and index services ran against the copy without a server or
  scheduler. Coordinator was enabled only in the copied settings.

## Coverage and incremental behavior

The snapshot contained 60 active chats and one archived chat, with 71 JSONL
segments totaling **601.5 MiB**. All 60 eligible chats indexed successfully;
none remained pending or failed. The archived chat was excluded.

| Operation | Samples | Median wall time | p95 | Median process CPU | History reads |
| --- | ---: | ---: | ---: | ---: | ---: |
| Fresh derived index | 1 | 135.52 s | — | 17.78 s | 60 |
| Unchanged refresh | 5 | 1.65 s | 2.15 s | 160 ms | 0 |
| One changed chat | 1 | 1.60 s | — | 189 ms | 1 |

Copying warmed filesystem caches; “fresh” describes the derived database, not
cold-disk performance. The change was a synthetic user turn appended only to the
copy. It included a two-character Chinese term, which was found afterward,
verifying a positive CJK result as well as the no-match case below.

After the incremental refresh: 5,574 chunks, **18.9 MiB** of projected text and
**70.8 MiB** for the checkpointed index. The index is about **11.8%** of the
complete source JSONL size, partly because tool results and archived history
are excluded. Peak RSS of the entire benchmark process was **187.8 MiB**,
including imports, ORM, JSON parsing and SQLite; this is not index-only memory.

## Search observations

Each service request includes ownership, revision and result validation.
Coordinator returns up to 10 excerpts; the palette up to 20 chats. Production
paths ran ten times per class; the literal Coordinator comparison ran five.
Every search reread **zero transcripts**.

| Query class | Coordinator median / p95 | Palette median / p95 | Coordinator median CPU | Literal Coordinator median CPU |
| --- | ---: | ---: | ---: | ---: |
| Common English | 1,048 / 1,634 ms | 1,600 / 2,609 ms | 125 ms | 294 ms |
| English AND terms | 1,491 / 3,550 ms | 942 / 1,381 ms | 122 ms | 339 ms |
| Less common English | 367 / 1,100 ms | 158 / 703 ms | 80 ms | 283 ms |
| Short Latin | 1,702 / 5,811 ms | 542 / 2,281 ms | 290 ms | 289 ms |
| Two-character CJK, absent | 79 / 172 ms | 80 / 281 ms | 16 ms | 207 ms |
| One-character CJK | 1,159 / 1,526 ms | 473 / 731 ms | 115 ms | 324 ms |
| Absent long term | 79 / 196 ms | 140 / 403 ms | 15 ms | 227 ms |

Three-or-more-character terms use FTS5 trigram search. Short CJK terms use
the shared character/bigram index. Short Latin Coordinator searches use the
literal fallback, while the palette searches catalog fields for those terms;
their result sets and costs differ. No FTS acceleration is claimed for the
short-Latin row.

These results verify complete discovery, incremental reads, shared FTS behavior
and bounded derived storage on this corpus. They also show that visible latency
can reach seconds on a loaded machine. They do not establish interactive latency
under controlled load, scaling to thousands of chats, HTTP/render time, native
Windows behavior, or cold-disk performance. Candidate validation and short-term
fallback remain useful profiling targets before widening rollout.

Only aggregate results are committed in
[coordinator-index-2026-10-16.json](coordinator-index-2026-10-16.json). User
identities, chat titles, transcript content and database snapshots remain private.
