"""Hand-off: move a Chat and its project folder between Runtimes.

A hand-off has two independent transfers, each a gzip tarball produced by the
source Runtime and consumed by the target Runtime:

* **Workspace files** (``workspace_files``) — the project folder, Git-aware.
  A fresh destination receives the working tree plus the repository itself;
  an existing checkout receives the working tree plus only the commits it is
  missing, as a ``git bundle``.
* **Chat bundle** (``chat_bundle``) — the Chat's conversation segments,
  ``meta.json``, plans, Scratchpad and the workspace memory. The target
  re-keys it into its own workspace and publishes it atomically.

The client (Desktop) streams each tarball from one Runtime to the other and
registers the destination folder in between. Neither Runtime contacts the
other directly.
"""
