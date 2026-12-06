"""Prepare historical schemas only inside an isolated installation fixture."""
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from alembic import command
from alembic.script import ScriptDirectory
from local_runtime.persistence.sql.upgrade import _build_alembic_config

root, database = (Path(value).resolve() for value in sys.argv[1:3])
assert root.name.startswith('cairnly-install-userflow-') and database.is_relative_to(root)
action = sys.argv[3]
config = _build_alembic_config(database)
if action == 'seed':
    assert not database.exists()
    database.parent.mkdir(parents=True, exist_ok=True)
    command.upgrade(config, sys.argv[4])
elif action == 'downgrade':
    # Only called after the real controller stops the test daemon.
    command.downgrade(config, '0003')
else:
    assert action == 'inspect'
with closing(sqlite3.connect(database)) as connection:
    revision = connection.execute('SELECT version_num FROM alembic_version').fetchone()[0]
    integrity = connection.execute('PRAGMA quick_check').fetchone()[0]
print(json.dumps(dict(revision=revision, head=ScriptDirectory.from_config(config).get_current_head(), integrity=integrity)))  # noqa: C408
