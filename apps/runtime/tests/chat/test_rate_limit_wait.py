"""A rate-limited model request waits on the same model until the limit lifts, then continues."""

from __future__ import annotations

import httpx2
import pytest
from local_runtime.chat.durable_model_request import DurableModelRequest, RecoveryAborted
from local_runtime.chat.rate_limit_wait import (
    RATE_LIMIT_STATUS,
    ModelRateLimitWait,
    RateLimitPlan,
    rate_limit_status_event,
    retry_after_seconds,
)
from local_runtime.chat.recovery_coordinator import RecoveryCoordinator
from local_runtime.persistence.chat.request_recovery import RecoveryCheckpoint, RecoveryStore

NOW = 1_800_000_000.0


class Clock:
    def __init__(self, now: float = NOW) -> None:
        self.now = now
        self.slept: list[float] = []

    def __call__(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.slept.append(seconds)
        self.now += seconds


def per_minute_limit(cooldown_until: float | None) -> dict:
    """A structured limit as a provider might report it alongside a 429."""
    return {
        "model": "deepseek-v4.1-flash",
        "rule": "token_limit",
        "window": "total_token_per_minute",
        "used": 10_600_000,
        "limit": 10_000_000,
        "cooldown_until": cooldown_until,
    }


def checkpoint(**changes) -> RecoveryCheckpoint:
    return RecoveryCheckpoint(
        request_id="request-1",
        chat_id="chat-1",
        workspace_id="workspace-1",
        user_message_id="user-1",
        llm_id="psh-coding",
        history_revision="revision-1",
        payload={"pre_turn_count": 0},
    ).model_copy(update=changes)


def rate_limited(status: int = 429, headers: dict[str, str] | None = None) -> Exception:
    from pydantic_ai.exceptions import ModelHTTPError

    request = httpx2.Request("POST", "https://model.invalid/v1/chat")
    error = ModelHTTPError(status, "psh-coding", {"error": {"type": "rate_limit_error"}})
    error.__cause__ = httpx2.HTTPStatusError(
        "rate limited",
        request=request,
        response=httpx2.Response(status, headers=headers or {}, request=request),
    )
    return error


async def no_emit(_kind, _payload):
    pass


@pytest.mark.asyncio
async def test_rate_limited_request_waits_on_the_same_model_and_continues(tmp_path):
    from local_runtime.chat.request_recovery import ModelRequestRecovery
    from local_runtime.llm.retry_transport import make_llm_http_client
    from pydantic_ai import Agent
    from pydantic_ai.exceptions import ModelHTTPError
    from pydantic_ai.models.function import FunctionModel

    clock = Clock()
    store = RecoveryStore(tmp_path)
    events: list[dict] = []
    calls: list[httpx2.Request] = []
    # More rate limits in a row than the request has attempts: waiting must
    # give back each limited send, or the sixth would exhaust the request.
    limited_sends = 6

    async def emit(kind, payload):
        events.append({"type": kind, **payload})

    async def transport(request):
        calls.append(request)
        if len(calls) <= limited_sends:
            return httpx2.Response(
                429,
                headers={"Retry-After": "42"},
                json={"error": {"type": "rate_limit_error"}},
            )
        return httpx2.Response(200, json={})

    def journal():
        return DurableModelRequest(
            store,
            checkpoint(),
            owner="runtime",
            sleep=clock.sleep,
            clock=clock,
            emit=emit,
        )

    recovery = ModelRequestRecovery(
        journal_factory=journal,
        sleep=clock.sleep,
        emit=emit,
        rate_limit_wait=ModelRateLimitWait(
            model="psh-coding",
            clock=clock,
            sleep=clock.sleep,
            max_unexplained=limited_sends,
        ),
    )
    async with make_llm_http_client(
        wrapped_transport=httpx2.MockTransport(transport),
        sleep=clock.sleep,
    ) as client:

        async def model(messages, info):
            response = await client.post("https://model.invalid/v1/chat")
            if response.status_code != 200:
                # As pydantic-ai's provider models do, the error carries the
                # response headers, and with them the Retry-After.
                raise ModelHTTPError(
                    response.status_code,
                    "psh-coding",
                    response.json(),
                    headers=dict(response.headers),
                )
            yield "carried on"

        result = await Agent(FunctionModel(stream_function=model), capabilities=[recovery]).run("hello")

    assert result.output == "carried on"
    assert len(calls) == limited_sends + 1
    waits = [event for event in events if event.get("status") == RATE_LIMIT_STATUS]
    assert len(waits) == limited_sends
    assert all(event["wait_seconds"] == 42 for event in waits)
    assert waits[0]["user_message_id"] == "user-1"
    assert "Continuing in 42s" in waits[0]["message"]
    # Each wait woke every 30 s to check the request was still wanted.
    assert clock.slept.count(30.0) == limited_sends
    assert sum(event.get("status") == "running" for event in events) == limited_sends
    assert not any(event.get("status") in {"switching_model", "llm_retrying"} for event in events)
    saved = await store.get("chat-1")
    assert saved.state == "model_completed"
    assert saved.llm_id == "psh-coding"
    assert saved.attempts == 1


@pytest.mark.asyncio
async def test_parked_request_survives_restart_and_resumes_only_after_the_limit_lifts(tmp_path):
    clock = Clock()
    store = RecoveryStore(tmp_path)
    await store.create(
        checkpoint(state="sending", attempts=3, claimed_by="old-runtime", payload={"messages": [], "pre_turn_count": 0})
    )
    limit = per_minute_limit(NOW + 300)
    parked = await store.defer_for_rate_limit(
        "chat-1",
        "request-1",
        "old-runtime",
        resume_at=NOW + 300,
        rate_limits=[limit],
    )
    assert parked.state == "retry_wait"
    assert parked.attempts == 2  # the limited send was given back
    assert parked.error_kind == "rate_limited"
    assert parked.payload["rate_limits"] == [limit]

    await store.reconcile_startup()
    resumed, waiting = [], []

    async def resume(record):
        resumed.append(record.request_id)

    async def validate(_record):
        return True

    async def notice(record):
        waiting.append(record.request_id)

    coordinator = RecoveryCoordinator(store, resume=resume, validate=validate, waiting=notice, clock=clock)
    await coordinator.tick()
    assert resumed == []
    assert waiting == ["request-1"]

    clock.now = NOW + 301
    await coordinator.tick()
    for task in list(coordinator._workers.values()):
        await task
    assert resumed == ["request-1"]


@pytest.mark.asyncio
async def test_resumed_request_sends_no_sooner_than_its_limit_lifts(tmp_path):
    clock = Clock()
    store = RecoveryStore(tmp_path)
    await store.create(
        checkpoint(
            state="retry_wait",
            attempts=2,
            claimed_by="runtime",
            next_attempt_at=NOW + 90,
            error_kind="rate_limited",
            payload={"messages": [], "pre_turn_count": 0},
        )
    )
    journal = DurableModelRequest(
        store,
        await store.get("chat-1"),
        owner="runtime",
        resumed=True,
        sleep=clock.sleep,
        clock=clock,
    )
    await journal.prepare([])
    await journal.before_send(httpx2.Request("POST", "https://model.invalid/v1/chat"), 3)
    assert clock.now >= NOW + 90
    saved = await store.get("chat-1")
    assert saved.state == "sending"
    assert saved.attempts == 3


@pytest.mark.asyncio
async def test_stopping_while_waiting_abandons_the_wait(tmp_path):
    clock = Clock()
    store = RecoveryStore(tmp_path)
    await store.create(
        checkpoint(state="sending", attempts=1, claimed_by="runtime", payload={"messages": [], "pre_turn_count": 0})
    )
    journal = DurableModelRequest(store, await store.get("chat-1"), owner="runtime", sleep=clock.sleep, clock=clock)
    journal.prepared = True
    await journal.rate_limited(NOW + 120, [])
    await store.update("chat-1", "request-1", state="cancelled")

    wait = ModelRateLimitWait(clock=clock, sleep=clock.sleep)
    with pytest.raises(RecoveryAborted):
        await wait.wait(RateLimitPlan(NOW + 120), emit=no_emit, validate=journal.validate_pending)
    assert clock.slept == []


@pytest.mark.asyncio
async def test_unexplained_rate_limit_backs_off_a_bounded_number_of_times():
    clock = Clock()
    wait = ModelRateLimitWait(clock=clock, default_wait=30, max_unexplained=2)
    first = await wait.plan(rate_limited(headers={"Retry-After": "7"}))
    assert first.resume_at == NOW + 7
    assert first.explained is False
    second = await wait.plan(rate_limited())
    assert second.resume_at == NOW + 30
    # The third 429 in a row fails as an ordinary error.
    assert await wait.plan(rate_limited()) is None
    wait.reset()
    assert await wait.plan(rate_limited()) is not None


def test_retry_after_is_read_from_the_failed_response():
    assert retry_after_seconds(rate_limited(headers={"Retry-After": "12"})) == 12
    date = "Sat, 01 Jan 2033 00:01:00 GMT"
    assert (
        retry_after_seconds(
            rate_limited(headers={"Retry-After": date}),
            now=1_988_150_400.0,
        )
        == 60
    )
    assert retry_after_seconds(rate_limited()) is None


def test_status_event_describes_the_countdown():
    event = rate_limit_status_event(
        NOW + 125,
        [per_minute_limit(NOW + 125)],
        now=NOW,
        user_message_id="user-1",
    )
    assert event["status"] == RATE_LIMIT_STATUS
    assert event["resume_at"] == NOW + 125
    assert event["wait_seconds"] == 125
    assert event["user_message_id"] == "user-1"
    assert event["message"] == "The model is rate limited. Continuing in 2m 05s."
    # Limits saved with a checkpoint ride along unchanged.
    assert event["rate_limits"] == [per_minute_limit(NOW + 125)]


@pytest.mark.asyncio
async def test_a_retry_after_longer_than_the_cap_fails_instead_of_waiting():
    clock = Clock()
    waiter = ModelRateLimitWait(clock=clock, sleep=clock.sleep, max_wait=600)
    assert await waiter.plan(rate_limited(headers={"retry-after": "3600"})) is None
    assert await waiter.plan(rate_limited(headers={"retry-after": "300"})) is not None


@pytest.mark.asyncio
async def test_retry_after_can_be_ignored():
    clock = Clock()
    told = rate_limited(headers={"retry-after": "120"})
    assert (await ModelRateLimitWait(clock=clock, default_wait=9).plan(told)).resume_at == NOW + 120
    plan = await ModelRateLimitWait(clock=clock, default_wait=9, honor_retry_after=False).plan(told)
    assert plan.resume_at == NOW + 9


@pytest.mark.asyncio
async def test_a_waiting_chat_checks_in_every_poll_interval():
    clock = Clock()
    waiter = ModelRateLimitWait(clock=clock, sleep=clock.sleep, poll_seconds=15)
    plan = await waiter.plan(rate_limited(headers={"retry-after": "40"}))
    checks = 0

    async def validate():
        nonlocal checks
        checks += 1

    await waiter.wait(plan, emit=no_emit, validate=validate)
    assert clock.slept == [15, 15, 10]
    assert checks == 4
