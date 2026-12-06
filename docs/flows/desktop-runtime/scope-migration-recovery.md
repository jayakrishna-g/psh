# Recover a login blocked by prepared chat files

A failed scope migration can copy chat files but roll back its SQLite rows.
If the original scope receives more turns, retry refuses the now-divergent
destination file. Both versions remain intact. Automatic conflict resolution is
not implemented: an unindexed destination may contain independent user data.

This support procedure applies only to a conflict inside
`<target-data-root>/workspaces/<workspace-id>/chats/<chat-id>/`. It does not
authorize replacing memory, customization, Scratchpad drafts, or indexed chats.

1. Record the exact conflict path, source and target scope IDs, and their data
   roots from the Runtime logs/doctor report. Keep credentials out of the report.
   Close Desktop and other clients using either scope. Use each instance's
   Runtime CLI `stop --json --user-id <scope>` with its existing launch environment;
   check `status --json` reports stopped. Do not delete storage lease files.
2. Hold `StorageOwner(data_root=root, database=root / "cairnly.db")` for both roots
   throughout inspection and repair, using the matching Runtime environment.
   If either lease cannot be acquired, stop here. No other writer may restart
   between checking SQLite and moving files. Copy both complete scope directories
   to timestamped backup directories outside both data roots, including
   SQLite sidecars and hidden `.pending`/`.torn` files. Retain those backups.
3. Open the target database read-only. Bind the affected chat ID to each query:

   ```sql
   SELECT id, user_id, workspace_id FROM chat WHERE id = ?;
   SELECT chat_id, seq, path FROM chat_segment WHERE chat_id = ?;
   ```

   **Both must return zero rows.** If either returns rows, preserve the destination
   as authoritative and escalate for a per-chat reconciliation. Do not rebuild
   the database to work around the conflict: recovery could publish prepared data.
4. Verify the source database identifies this chat with the intended owner and
   workspace. Verify its files contain the latest turns. Resolve paths under the
   expected roots; refuse symlinks, junctions, or a path escaping either root.
   Compare the target files against the saved source and target backups.
5. Rename the entire affected **unindexed** target chat directory to a fresh
   `<target-data-root>/migration-repair-backup/<timestamp>/<workspace-id>/<chat-id>`
   directory. Keep every byte and hidden marker. Never overwrite an existing
   archive and never merge segments by appending text. This moves the prepared
   chat outside the filesystem recovery scan while preserving it for inspection.
6. Release the leases, restart the original client, and retry login/finalization.
   Verify the destination chat, recent messages, and agent context after restart.
   Existing destination-only chats must remain unchanged. Keep both snapshots
   and the archived prepared directory until the result has been accepted.

The regression
`test_archiving_unindexed_prepared_chat_unblocks_divergent_retry_without_byte_loss`
reproduces commit failure, source advancement, and blocked retry, then checks this
archive-and-retry procedure preserves the old bytes, imports the complete source,
and leaves unrelated destination chats intact. A first-class transactional repair
command remains a follow-up; this is an operator procedure, not automatic repair.
