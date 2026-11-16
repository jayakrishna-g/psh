"""Short-lived fixture that holds a SQLite file below a launcher process."""
import json
import os
import socket
import sqlite3
import subprocess
import sys
import time

if len(sys.argv) == 1:
    child = subprocess.Popen([sys.executable, __file__, 'worker'])
    child.wait(timeout=20)
else:
    with sqlite3.connect(os.environ['FIXTURE_DATABASE']) as database:
        database.execute('create table if not exists fixture (value text)')
        database.execute('begin exclusive')
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            listener.listen()
            print(json.dumps({'ready': True, 'port': listener.getsockname()[1]}), flush=True)
            # Failsafe for the regression's red run: no child lives indefinitely.
            time.sleep(15)
