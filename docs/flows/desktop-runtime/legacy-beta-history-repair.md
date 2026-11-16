# Older Beta history repair note

Betas built before MR !575's tail-quarantine fix could leave an incomplete JSON
record between complete messages after a crash. Live history could still appear
readable, but chat recovery or database rebuild rejects that segment with
`invalid_segment`. Updating prevents this form of damage on future appends;
it does not automatically rewrite an already damaged transcript. A working chat
does not need a preventive database rebuild.

For an affected chat, use a targeted repair with the user or support operator:

1. Update Desktop and its matching Runtime/SDK. Close Desktop to prevent it from
   restarting Runtime, then stop the verified Runtime for the affected data
   directory and user scope. Normal Desktop quit alone leaves the daemon alive.
   Resolve an ownership refusal before editing storage.
2. Preserve a complete copy of that scoped data directory, including JSONL,
   metadata, the database, and any WAL/SHM files. Keep the original unchanged and
   perform inspection and repair on another copy.
3. Locate the reported `segment-NNN.jsonl`. The read-only command below reports
   invalid line numbers, byte offsets, and lengths without printing messages or
   credentials. Its output is diagnostic evidence, not permission to discard a
   row: an invalid line may indicate another form of corruption.
4. For a confirmed incomplete fragment, preserve its exact bytes in a separate
   `.torn` sidecar on the repair copy, then remove only that fragment from the
   copy. Keep every complete record byte-for-byte and in its original order.
   The missing portion of an interrupted message cannot be reconstructed from
   that fragment alone; compare any available backup before accepting loss.
5. Validate the repaired segments and review recovered chat/message history
   before replacing the affected file under stopped Runtime ownership. Keep the
   original backup. Use database rebuild only if still required: it preserves
   the old database but does not restore SQLite-only state such as queued
   prompts, credentials, pins, or archive markers. Its existing confirmation
   requirement still applies.

Run against the **copy** of the affected file:

```bash
python3 - /absolute/path/to/repair-copy/segment-000.jsonl <<'PY'
import json
import sys
from pathlib import Path

def reject_constant(value):
    raise ValueError("non-finite JSON number")

offset = 0
invalid = 0
for number, line in enumerate(Path(sys.argv[1]).read_bytes().splitlines(keepends=True), 1):
    if line.strip():
        try:
            row = json.loads(line.decode("utf-8"), parse_constant=reject_constant)
            if not isinstance(row, dict) or not isinstance(row.get("kind"), str):
                raise ValueError("record has no string kind")
        except (ValueError, UnicodeError):
            invalid += 1
            print(f"invalid line={number} byte_offset={offset} byte_length={len(line)}")
    offset += len(line)
print(f"invalid_lines={invalid}; inspected_bytes={offset}; file unchanged")
PY
```

This procedure intentionally does not include a bulk "delete invalid rows"
command. Strict recovery continues to surface interior corruption, so complete
messages cannot silently disappear during an automatic repair.
