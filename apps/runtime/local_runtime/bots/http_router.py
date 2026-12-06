"""Bots API. Credentials and target validation stay in the local runtime."""

from __future__ import annotations

import asyncio
from typing import Annotated, Any, Literal
from uuid import UUID, uuid4

import httpx2
from fastapi import APIRouter, HTTPException, Path, Query
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator
from starlette.types import Receive, Scope, Send

from local_runtime.auth.facade import AuthenticatedAccount, AuthFacade
from local_runtime.bots.a2a_client import A2AClient
from local_runtime.bots.catalog import load_bot_catalog
from local_runtime.bots.config import A2ABot, BotsConfigError, ChatCompletionsBot
from local_runtime.bots.errors import BotError
from local_runtime.bots.personal import PersonalA2ABot, PersonalBotsStore
from local_runtime.bots.service import BotCompletionsService, BotReply
from local_runtime.deps import AuthFacadeDep, BotCompletionsServiceDep, SettingsDep
from local_runtime.settings import RuntimeSettings

router = APIRouter(prefix="/api/bots", tags=["bots"])
AccountId = Annotated[str, Query(min_length=1, max_length=200)]
BotId = Annotated[str, Path(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$")]


class Bot(BaseModel):
    id: str
    name: str
    description: str
    is_agent: bool
    kind: Literal["chat_completions", "a2a"]
    revision: str
    source: Literal["company", "personal"] = "company"


class Catalog(BaseModel):
    items: list[Bot]
    has_more: bool
    page_token: str | None = None


class BotMessage(BaseModel):
    id: str
    text: str
    kind: str
    is_mine: bool
    created_at: int
    deleted: bool
    streaming: bool | None = None
    request_id: str | None = None
    status: Literal["streaming", "complete", "cancelled", "interrupted", "error"] | None = None
    error_code: str | None = None
    version: int | None = None


class Conversation(BaseModel):
    items: list[BotMessage]
    has_more: bool
    page_token: str | None
    chat_url: str | None = None


class SendMessage(BaseModel):
    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
    request_id: UUID
    bot_revision: Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{64}$")] | None = None


def _bot_http_error(error: BotError) -> HTTPException:
    return HTTPException(error.status, {"code": error.code, "message": error.message})


class AddPersonalA2ABot(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["a2a"] = "a2a"
    agent_card_url: str = Field(min_length=1, max_length=4096)
    name: str = Field(default="", max_length=200)
    description: str = Field(default="", max_length=2000)

    @field_validator("agent_card_url")
    @classmethod
    def validate_url(cls, value: str) -> str:
        return A2ABot.validate_card_url(value.strip())


async def _personal_account(auth: AuthFacade, account_id: str) -> AuthenticatedAccount:
    account = await auth.capture_authenticated_account(expected_user_id=account_id)
    if account is None:
        raise HTTPException(412, "Sign in to Cairnly again to manage bots.")
    return account


@router.post("/personal", response_model=Bot, status_code=201)
async def add_personal_bot(
    auth: AuthFacadeDep,
    settings: SettingsDep,
    account_id: AccountId,
    body: AddPersonalA2ABot,
) -> dict[str, Any]:
    account = await _personal_account(auth, account_id)
    try:
        bot = PersonalA2ABot(
            id=f"personal-{uuid4().hex}",
            name=body.name.strip() or "A2A agent",
            kind="a2a",
            agent_card_url=body.agent_card_url,
            accounts=[account.user_id],
        )
        async with asyncio.timeout(20):
            card = await A2AClient(bot, None).inspect_card()
        requirements = card.get("securityRequirements", [])
        if not isinstance(requirements, list) or any(
            not isinstance(requirement, dict)
            or not isinstance(requirement.get("schemes", {}), dict)
            for requirement in requirements
        ):
            raise BotError(
                502,
                "bots_endpoint_protocol",
                "The Agent Card has invalid authentication details.",
            )
        if requirements and all(requirement.get("schemes") for requirement in requirements):
            raise BotError(403, "bots_endpoint_auth", "This agent requires authentication.")
        name = body.name.strip() or card.get("name")
        description = body.description.strip() or card.get("description", "")
        if not isinstance(name, str) or not name.strip() or not isinstance(description, str):
            raise BotError(
                502, "bots_endpoint_protocol", "The Agent Card has invalid bot details."
            )
        bot = PersonalA2ABot.model_validate(
            {
                **bot.model_dump(),
                "name": name.strip()[:200],
                "description": description[:2000],
            }
        )
        if not await auth.authenticated_account_is_current(account):
            raise BotError(409, "bots_account_changed", "Your account changed. Try again.")
        await PersonalBotsStore(settings, account.user_id).add(bot)
        return bot.public_metadata()
    except BotError as error:
        raise _bot_http_error(error) from None
    except BotsConfigError as error:
        raise HTTPException(error.status, {"code": error.code, "message": str(error)}) from None
    except (httpx2.HTTPError, OSError, TimeoutError):
        raise HTTPException(
            502,
            {
                "code": "bots_endpoint_unavailable",
                "message": "Could not connect to the bot. Try again.",
            },
        ) from None


@router.delete("/personal/{bot_id}", status_code=204)
async def remove_personal_bot(
    auth: AuthFacadeDep,
    settings: SettingsDep,
    account_id: AccountId,
    bot_id: BotId,
) -> Response:
    account = await _personal_account(auth, account_id)
    try:
        await PersonalBotsStore(settings, account.user_id).remove(bot_id)
    except BotError as error:
        raise _bot_http_error(error) from None
    except BotsConfigError as error:
        raise HTTPException(error.status, {"code": error.code, "message": str(error)}) from None
    return Response(status_code=204)


async def _completion_target(
    auth: AuthFacade,
    settings: RuntimeSettings,
    account_id: str,
    bot_id: str,
    revision: str | None = None,
) -> tuple[AuthenticatedAccount, ChatCompletionsBot | A2ABot]:
    try:
        account = await auth.capture_authenticated_account(expected_user_id=account_id)
        if account is None:
            raise BotError(412, "bots_sign_in_required", "Sign in to Cairnly again to access bots.")
        config = await load_bot_catalog(settings, auth, account)
        bot = config.find(bot_id, account_id)
        if bot is None:
            raise BotError(
                404,
                "bots_unavailable",
                "This bot is unavailable to your account. Refresh the directory.",
            )
        if not isinstance(bot, (ChatCompletionsBot, A2ABot)):
            raise BotError(400, "bots_wrong_transport", "This bot type is not supported.")
        if revision is not None and revision != bot.revision:
            raise BotError(
                409,
                "bots_account_changed",
                "The bot configuration changed. Refresh the directory before continuing.",
            )
        if not await auth.authenticated_account_is_current(account):
            raise BotError(
                409, "bots_account_changed", "Your account changed. Refresh before continuing."
            )
        return account, bot
    except BotError as error:
        raise _bot_http_error(error) from None
    except BotsConfigError as error:
        raise HTTPException(error.status, {"code": error.code, "message": str(error)}) from None


class _BotStreamingResponse(StreamingResponse):
    def __init__(self, service: BotCompletionsService, reply: BotReply) -> None:
        # Reserve before headers so quotas remain ordinary, actionable HTTP errors.
        self.subscription = service.subscribe(reply)
        super().__init__(
            service.events(reply, self.subscription),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache, no-store", "X-Accel-Buffering": "no"},
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            # Disconnect/cancellation can happen before the iterator starts.
            self.subscription.close()


def _completion_response(service: BotCompletionsService, reply: BotReply) -> Response:
    return _BotStreamingResponse(service, reply)


@router.get(
    "/{bot_id}/completions/messages", response_model=Conversation, response_model_exclude_unset=True
)
async def completion_history(
    auth: AuthFacadeDep,
    settings: SettingsDep,
    service: BotCompletionsServiceDep,
    account_id: AccountId,
    bot_id: BotId,
    page_token: Annotated[str | None, Query(max_length=2048)] = None,
    bot_revision: Annotated[str | None, Query(pattern=r"^[a-f0-9]{64}$")] = None,
) -> dict[str, Any]:
    account, bot = await _completion_target(auth, settings, account_id, bot_id, bot_revision)
    try:
        return await service.history(account, bot, page_token)
    except BotError as error:
        raise _bot_http_error(error) from None


@router.post("/{bot_id}/completions")
async def start_completion(
    auth: AuthFacadeDep,
    settings: SettingsDep,
    service: BotCompletionsServiceDep,
    account_id: AccountId,
    bot_id: BotId,
    body: SendMessage,
) -> Response:
    account, bot = await _completion_target(auth, settings, account_id, bot_id, body.bot_revision)
    try:
        reply = await service.start(account, bot, body.text, str(body.request_id))
        return _completion_response(service, reply)
    except BotError as error:
        raise _bot_http_error(error) from None


@router.get("/{bot_id}/completions/{request_id}")
async def watch_completion(
    auth: AuthFacadeDep,
    settings: SettingsDep,
    service: BotCompletionsServiceDep,
    account_id: AccountId,
    bot_id: BotId,
    request_id: UUID,
    bot_revision: Annotated[str | None, Query(pattern=r"^[a-f0-9]{64}$")] = None,
) -> Response:
    account, bot = await _completion_target(auth, settings, account_id, bot_id, bot_revision)
    try:
        return _completion_response(service, await service.existing(account, bot, str(request_id)))
    except BotError as error:
        raise _bot_http_error(error) from None


@router.post("/{bot_id}/completions/{request_id}/cancel")
async def cancel_completion(
    auth: AuthFacadeDep,
    settings: SettingsDep,
    service: BotCompletionsServiceDep,
    account_id: AccountId,
    bot_id: BotId,
    request_id: UUID,
    bot_revision: Annotated[str | None, Query(pattern=r"^[a-f0-9]{64}$")] = None,
) -> dict[str, Any]:
    account, bot = await _completion_target(auth, settings, account_id, bot_id, bot_revision)
    try:
        reply = await service.existing(account, bot, str(request_id))
        return await service.cancel(reply)
    except BotError as error:
        raise _bot_http_error(error) from None


@router.get("", response_model=Catalog, response_model_exclude_unset=True)
async def list_bots(
    auth: AuthFacadeDep,
    settings: SettingsDep,
    account_id: AccountId,
    query: Annotated[str, Query(max_length=50)] = "",
) -> Any:
    try:
        account = await auth.capture_authenticated_account(expected_user_id=account_id)
        if account is None:
            raise HTTPException(412, "Sign in to Cairnly again to access bots.")
        config = await load_bot_catalog(settings, auth, account)
        if not await auth.authenticated_account_is_current(account):
            raise HTTPException(409, "Your account changed. Refresh the bot list.")
        return {
            "items": [
                bot.public_metadata()
                for bot in config.bots
                if bot.visible_to(account_id)
                and query.casefold() in f"{bot.name} {bot.description}".casefold()
            ],
            "has_more": False,
        }
    except BotsConfigError as error:
        raise HTTPException(error.status, {"code": error.code, "message": str(error)}) from None


@router.get("/{bot_id}", response_model=Bot)
async def bot_metadata(
    auth: AuthFacadeDep,
    settings: SettingsDep,
    account_id: AccountId,
    bot_id: BotId,
) -> dict[str, Any]:
    account = await auth.capture_authenticated_account(expected_user_id=account_id)
    if account is None:
        raise HTTPException(412, "Sign in to Cairnly again to access bots.")
    try:
        config = await load_bot_catalog(settings, auth, account)
    except BotsConfigError as error:
        raise HTTPException(error.status, {"code": error.code, "message": str(error)}) from None
    bot = config.find(bot_id, account_id)
    if bot is None:
        raise HTTPException(404, "This bot is unavailable. Refresh the bot list.")
    if not await auth.authenticated_account_is_current(account):
        raise HTTPException(409, "Your account changed. Refresh the bot list.")
    return bot.public_metadata()
