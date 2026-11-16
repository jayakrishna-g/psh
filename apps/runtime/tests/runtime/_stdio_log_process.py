"""A daemon stand-in whose stdout/stderr a launcher redirected into a log file.

It runs a long-lived child that inherits stderr, as stdio MCP servers do, and
rotates the log between rounds of output from both processes.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

from local_runtime.runtime.log_files import StdioLogRotator

_MCP_SERVER = (
    "import sys\n"
    "for line in sys.stdin:\n"
    "    sys.stderr.write('mcp ' + line)\n"
    "    sys.stderr.flush()\n"
    "    print('ack', flush=True)\n"
)


def main() -> None:
    path = Path(sys.argv[1])
    rotator = StdioLogRotator.for_redirected_stdio(path, max_bytes=4096, keep=2)
    assert rotator is not None, "stdio is not redirected into the log"
    server = subprocess.Popen(
        [sys.executable, "-c", _MCP_SERVER],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    assert server.stdin is not None and server.stdout is not None

    def mcp_writes(line: str) -> None:
        server.stdin.write(line + "\n")
        server.stdin.flush()
        assert server.stdout.readline() == "ack\n"

    for index in range(3):
        print(f"round{index} " + "x" * 5000, flush=True)
        mcp_writes(f"during{index}")
        assert rotator.rotate_if_needed()
    mcp_writes("after")
    print("tail", flush=True)
    server.stdin.close()
    server.wait(timeout=30)


if __name__ == "__main__":
    main()
