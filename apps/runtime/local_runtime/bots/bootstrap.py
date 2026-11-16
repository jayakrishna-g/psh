"""Bot services wired by the Runtime composition root."""

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from local_runtime.auth.facade import AuthFacade
from local_runtime.bots.interactions import BotInteractions
from local_runtime.bots.request_store import BotRequestStore
from local_runtime.bots.service import BotCompletionsService
from local_runtime.bots.store import SqliteBotConversationStore
from local_runtime.settings import RuntimeSettings


def create_bot_services(
    settings: RuntimeSettings, auth: AuthFacade, sessions: async_sessionmaker[AsyncSession]
) -> tuple[BotCompletionsService, BotInteractions]:
    replies = BotCompletionsService(
        settings=settings, auth=auth, store=SqliteBotConversationStore(sessions)
    )
    interactions = BotInteractions(
        settings=settings,
        auth=auth,
        completions=replies,
        store=BotRequestStore(sessions),
    )
    return replies, interactions
