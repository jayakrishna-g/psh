"""One prompt turn of a ``ChatAgent``, split by concern.

``ChatAgent`` owns the chat's lifecycle and its built runtime; a turn is
driven by ``TurnRunner`` (``runner.py``), which shares one ``TurnState``
(``state.py``) with the collaborators that each own a part of the turn:

- ``seed.py`` — where the turn starts: a new prompt, or a resumed approval,
  elicitation or model request.
- ``recovery.py`` — the durable model-request journal and model fallback.
- ``usage.py`` — token usage and the context size recorded for the chat.
- ``compaction.py`` — summarizing history when the context is nearly full.
- ``steering_delivery.py`` — messages steered into the running turn.
- ``persistence.py`` — saving the finished, stopped or failed turn.
- ``stream_errors.py`` / ``events.py`` — pure helpers for wire events.

The collaborators read the agent's built runtime (``agent._agent``,
``agent._backend``, ...) live rather than copying it, because a model
fallback or an approval-resume rebuild replaces it in the middle of a turn.
"""
