"""Chat orchestration and API-facing chat services.

Persistence is unified under ``local_runtime.persistence``: SQLite row stores in
``persistence.sql``, JSONL/file primitives in ``persistence.files``, and the
per-chat stores (messages, metadata, turns, plans, codec) in ``persistence.chat``.
"""
