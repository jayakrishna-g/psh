"""The todo list as a plugin."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from fastapi import APIRouter
from local_runtime.harness.capabilities.todo.capability import RuntimeTodoCapability
from local_runtime.harness.capabilities.todo.storage import ChatTodoStorage
from local_runtime.plugins.api import CHATS, PluginContext, CairnlyPlugin
from pydantic_ai.capabilities import AbstractCapability


class TodoPlugin(CairnlyPlugin):
    name = "todo"
    requires = (CHATS,)

    def capabilities(self, ctx: PluginContext) -> Sequence[AbstractCapability[Any]]:
        agent = ctx.agent
        if agent is None or agent.chat is None:
            return [RuntimeTodoCapability(ChatTodoStorage())]
        storage = ChatTodoStorage.from_chat(
            agent.chat, chat_service=ctx.service(CHATS), user_id=agent.user_id
        )
        return [RuntimeTodoCapability(storage)]

    def routes(self, ctx: PluginContext) -> APIRouter:
        # Imported here: the route dependencies import the session manager,
        # which imports the plugins.
        from local_runtime.harness.capabilities.todo.router import router

        return router
