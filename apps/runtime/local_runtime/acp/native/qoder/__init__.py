"""Qoder through its own Agent SDK, on the user's own ``qodercli`` and its login.

Qoder's Python SDK is a fork of Anthropic's Agent SDK, so a chat runs as a
Claude one does (:mod:`..agent_sdk`). Its license does not let Cairnly ship it,
so Cairnly fetches the SDK's source on the user's machine when they turn Qoder
on (:mod:`.sdk`); its published wheels carry a CLI of their own, which Cairnly
never uses.
"""
