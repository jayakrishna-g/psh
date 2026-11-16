"""Load the administrator's catalog for the captured Runtime account."""

from __future__ import annotations

from local_runtime.auth.facade import AuthenticatedAccount, AuthFacade
from local_runtime.bots.config import (
    A2ABot,
    BotsConfig,
    BotsConfigError,
    ChatCompletionsBot,
    load_bots_config,
)
from local_runtime.bots.personal import PersonalBotsStore
from local_runtime.gateway.proxy import GatewayProxy
from local_runtime.settings import RuntimeSettings


async def load_bot_catalog(
    settings: RuntimeSettings,
    auth: AuthFacade,
    account: AuthenticatedAccount,
    *,
    gateway: GatewayProxy | None = None,
) -> BotsConfig:
    async def check_owner() -> None:
        if not await auth.authenticated_account_is_current(account):
            raise BotsConfigError(
                "Your account changed. Refresh the bot directory.",
                status=409,
                code="bots_account_changed",
            )

    await check_owner()
    personal = await PersonalBotsStore(settings, account.user_id).load()
    if settings.bots_config_path is not None:
        # Explicit development override. A leftover implicit data/bots.json
        # cannot shadow an administrator disabling a target in the catalog.
        result = await load_bots_config(settings)
    else:
        owned_gateway = gateway is None
        gateway = gateway or GatewayProxy(settings, auth)
        try:
            payload = await gateway.request_json(method="GET", path="/v1/store/bots")
            result = BotsConfig.model_validate(payload)
            if result.discovery:
                raise ValueError("Admin-managed catalogs cannot enable unrestricted discovery")
        except Exception:
            # Never return stale targets after a failed read: an admin may
            # have removed access. Provider details and definitions stay private.
            await check_owner()
            if not personal:
                raise BotsConfigError(
                    "The bot catalog is unavailable. Try refreshing in a moment.",
                    status=503,
                    code="bots_catalog_unavailable",
                ) from None
            # Personal entries remain usable offline. Never keep a stale company target.
            result = BotsConfig(bots=[])
        finally:
            if owned_gateway:
                await gateway.aclose()
    await check_owner()
    # Only chat-completions and A2A bots are supported; other kinds and
    # directory discovery are dropped.
    company = [bot for bot in result.bots if isinstance(bot, (ChatCompletionsBot, A2ABot))]
    company_ids = {bot.id for bot in company}
    return result.model_copy(
        update={
            "discovery": False,
            "bots": [*company, *(bot for bot in personal if bot.id not in company_ids)],
        }
    )
