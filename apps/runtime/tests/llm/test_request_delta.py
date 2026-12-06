"""Gateway deltas must rebuild the exact body, fall back once, and respect the send budget."""

import gzip
import json

import httpx2
import pytest
from local_runtime.llm.retry_transport import LlmRequestAttemptBudget, bind_llm_attempt_budget
from cairnly_sdk.request_delta import (
    DELTA_BASE_HEADER,
    DELTA_CACHE_HEADER,
    DELTA_CONVERSATION_HEADER,
    DELTA_HEADER,
    DELTA_MIN_BODY_BYTES,
    DeltaError,
    apply_delta,
    body_sha256,
    canonical_json,
    conversation_slot,
    parse_envelope,
)

ENDPOINT = "https://gateway.test/llm/v1/chat/completions"
GZIP = {"request_gzip": {"max_encoded_bytes": 16 * 1024 * 1024, "max_decoded_bytes": 64 * 1024 * 1024}}
DELTA = {"request_delta": {"version": 1, "ttl_seconds": 600, "max_bases": 8}}
CACHED = {"request_delta": {**DELTA["request_delta"], "cache": "v2"}}
HEADERS = {"Content-Type": "application/json", "Authorization": "Bearer synthetic"}


class Clock:
    now = 1000.0

    def __call__(self):
        return self.now


def transcript(steps, *, system="You are Cairnly. 你好", trace="turn-1", tool_output=1000, chat=None):
    messages = [{"role": "system", "content": system}]
    if chat is not None:
        messages.append({"role": "user", "content": f"Chat {chat}: look at the code."})
    for step in range(steps):
        messages += [
            {
                "role": "assistant",
                "content": None,
                "tool_calls": [
                    {
                        "id": f"call_{step}",
                        "type": "function",
                        "function": {"name": "read", "arguments": json.dumps({"path": f"{step}.py"})},
                    }
                ],
            },
            {"role": "tool", "tool_call_id": f"call_{step}", "content": f"{step}: 代码 line\n" * tool_output},
        ]
    return {
        "messages": messages,
        "model": "cairnly-coding",
        "stream": True,
        "tools": [{"type": "function", "function": {"name": "read", "parameters": {"type": "object"}}}],
        "metadata": {"trace_id": trace, "app_source": "cairnly-desktop"},
    }


class Gateway:
    """llm-proxy's contract, rebuilt with the same SDK code."""

    def __init__(self, *, advertise=True, cache=False):
        self.advertise = advertise
        # Cache v2: every large body is kept, newest two per conversation slot.
        self.cache = cache
        self.slots: dict[str, list[str]] = {}
        self.bases: dict[str, bytes] = {}
        self.sent: list[httpx2.Request] = []
        self.received: list[bytes] = []
        self.statuses: list[int] = []
        self.confirm = True
        self.max_bases = 8
        # A replica from before deltas: rejects an envelope as invalid JSON input.
        self.old_replica = False

    def headers(self):
        headers = {"X-Cairnly-Request-Gzip": "max_encoded_bytes=16777216; max_decoded_bytes=67108864"}
        if self.advertise is not None:  # None: a gateway from before deltas
            headers[DELTA_HEADER] = (
                f"v1; ttl_seconds=600; max_bases={self.max_bases}" if self.advertise else "disabled"
            )
            if self.advertise and self.cache:
                headers[DELTA_CACHE_HEADER] = "v2"
        return headers

    def keep(self, request, content):
        digest = body_sha256(content)
        self.bases[digest] = content
        if self.cache and request.headers.get(DELTA_CACHE_HEADER) == "v2":
            slot = conversation_slot(
                json.loads(content)["messages"], request.headers.get(DELTA_CONVERSATION_HEADER)
            )
            kept = [digest, *[d for d in self.slots.get(slot, []) if d != digest]]
            for gone in kept[2:]:
                self.bases.pop(gone, None)
            self.slots[slot] = kept[:2]
        else:
            # A cache-v2 proxy keeps a legacy working set when the request
            # uses legacy selection, even if its response advertises v2.
            kept = [digest, *[d for d in self.slots.get("legacy", []) if d != digest]]
            for gone in kept[32:]:
                self.bases.pop(gone, None)
            self.slots["legacy"] = kept[:32]
        return digest

    def __call__(self, request: httpx2.Request) -> httpx2.Response:
        self.sent.append(request)
        content = request.content
        if request.headers.get("content-encoding") == "gzip":
            content = gzip.decompress(content)
        mode = request.headers.get(DELTA_HEADER)
        if self.statuses:
            return httpx2.Response(self.statuses.pop(0), headers=self.headers(), request=request)
        if mode == "v1" and self.old_replica:
            return httpx2.Response(422, json={"detail": "messages: field required"}, request=request)
        if mode == "v1":
            try:
                digest, envelope = parse_envelope(content)
                if digest not in self.bases:
                    error = "delta_base_missing"
                else:
                    content = apply_delta(self.bases[digest], envelope)
                    error = None
            except DeltaError:
                error = "delta_invalid"
            if error:
                return httpx2.Response(
                    409, headers={**self.headers(), "X-Cairnly-Error-Type": error}, request=request
                )
        self.received.append(content)
        headers = self.headers()
        # Without (advertised) delta support, the header is ignored.
        asked = mode in {"v1", "base"} or (self.cache and len(content) >= DELTA_MIN_BODY_BYTES)
        if asked and self.confirm and self.advertise:
            headers[DELTA_BASE_HEADER] = self.keep(request, content)
        return httpx2.Response(200, headers=headers, json={}, request=request)


async def no_sleep(_):
    pass


def client_for(gateway, *, clock=None, enabled=True, cache=False):
    from local_runtime.gateway.llm import make_gateway_http_client
    from local_runtime.gateway.request_delta import GatewayDeltaPolicy
    from local_runtime.gateway.request_gzip import GatewayGzipPolicy

    clock = clock or Clock()
    compression = GatewayGzipPolicy(enabled=enabled)
    compression.update({"cairnly_capabilities": GZIP}, ttl_seconds=300)
    delta = GatewayDeltaPolicy(enabled=enabled, clock=clock)
    delta.update({"cairnly_capabilities": CACHED if cache else DELTA})
    client = make_gateway_http_client(
        gateway_url="https://gateway.test",
        compression=compression,
        delta=delta,
        wrapped_transport=httpx2.MockTransport(gateway),
        sleep=no_sleep,
    )
    # Expiry is checked against the same clock as the policy.
    client._transport._clock = clock
    return client, delta


async def post(client, value, conversation=None):
    headers = {**HEADERS, DELTA_CONVERSATION_HEADER: conversation} if conversation else HEADERS
    response = await client.post(ENDPOINT, content=canonical_json(value), headers=headers)
    assert response.status_code == 200
    return response


def modes(gateway):
    return [request.headers.get(DELTA_HEADER) for request in gateway.sent]


def wire_bytes(request):
    return len(request.content)


@pytest.mark.asyncio
@pytest.mark.parametrize("cache", [False, True])
async def test_runtime_cache_declaration_matches_its_base_selection_on_full_and_delta_requests(cache):
    gateway = Gateway(cache=cache)
    client, _ = client_for(gateway, cache=cache)
    async with client:
        await post(client, transcript(4))
        await post(client, transcript(5))
    assert [request.headers.get(DELTA_CACHE_HEADER) for request in gateway.sent] == [
        "v2" if cache else None, "v2" if cache else None,
    ]
    assert gateway.received == [canonical_json(transcript(n)) for n in (4, 5)]


@pytest.mark.asyncio
@pytest.mark.parametrize("conversation", [None, "explicit-conversation"])
async def test_conversation_slot_derivation_runs_off_the_event_loop(monkeypatch, conversation):
    import threading

    from local_runtime.gateway import request_delta

    event_loop_thread = threading.get_ident()
    slot_threads = []
    derive_slot = request_delta.conversation_slot

    def observed_slot(messages, explicit=None):
        slot_threads.append(threading.get_ident())
        return derive_slot(messages, explicit)

    monkeypatch.setattr(request_delta, "conversation_slot", observed_slot)
    gateway = Gateway(cache=True)
    client, _ = client_for(gateway, cache=True)
    value = transcript(4)
    async with client:
        await post(client, value, conversation=conversation)
    assert gateway.received == [canonical_json(value)]
    assert slot_threads and all(t != event_loop_thread for t in slot_threads)


@pytest.mark.asyncio
async def test_steps_send_only_new_messages_and_rebuild_exact_bytes():
    gateway = Gateway()
    client, _ = client_for(gateway)
    bodies = [transcript(steps) for steps in (4, 5, 6)] + [transcript(7, trace="turn-2")]
    async with client:
        for value in bodies:
            await post(client, value)
    assert gateway.received == [canonical_json(value) for value in bodies]
    assert modes(gateway) == ["base", "v1", "v1", "v1"]
    for request, value in zip(gateway.sent[1:], bodies[1:], strict=True):
        assert wire_bytes(request) * 3 < len(canonical_json(value))
    assert gateway.sent[1].headers["authorization"] == "Bearer synthetic"
    assert int(gateway.sent[1].headers["content-length"]) == len(gateway.sent[1].content)


@pytest.mark.asyncio
async def test_lost_base_resends_the_full_body_once_gzipped():
    gateway = Gateway()
    client, _ = client_for(gateway)
    budget = LlmRequestAttemptBudget()
    async with client:
        await post(client, transcript(4))
        gateway.bases.clear()  # Redis eviction, proxy restart, another region
        with bind_llm_attempt_budget(budget):
            await post(client, transcript(5))
        await post(client, transcript(6))
    assert modes(gateway) == ["base", "v1", "base", "v1"]
    assert gateway.sent[2].headers["content-encoding"] == "gzip"
    assert gzip.decompress(gateway.sent[2].content) == canonical_json(transcript(5))
    assert budget.attempts == 2
    assert gateway.received[-1] == canonical_json(transcript(6))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reason", ["delta_base_missing", "delta_invalid", "unsupported_replica", "envelope_retries_exhausted"]
)
async def test_full_body_resends_report_the_reason_without_changing_the_attempt_budget(reason):
    from structlog.testing import capture_logs

    gateway = Gateway()
    client, _ = client_for(gateway)
    budget = LlmRequestAttemptBudget()
    async with client:
        await post(client, transcript(4))
        if reason == "delta_base_missing":
            gateway.bases.clear()
        elif reason == "delta_invalid":
            gateway.bases[body_sha256(canonical_json(transcript(4)))] = b'{"messages":[]}'
        elif reason == "unsupported_replica":
            gateway.old_replica, gateway.advertise = True, None
        else:
            gateway.statuses = [503] * 4
        with capture_logs() as logs, bind_llm_attempt_budget(budget):
            await post(client, transcript(5))

    resends = [item for item in logs if item["event"] == "gateway_request_delta_retrying_full_body"]
    assert len(resends) == 1
    assert resends[0]["reason"] == reason
    assert budget.attempts == (5 if reason == "envelope_retries_exhausted" else 2)
    assert gateway.received[-1] == canonical_json(transcript(5))


@pytest.mark.asyncio
async def test_retries_reuse_the_prepared_delta_body():
    gateway = Gateway()
    client, _ = client_for(gateway)
    async with client:
        await post(client, transcript(4))
        gateway.statuses = [503, 502]
        await post(client, transcript(5))
    assert modes(gateway) == ["base", "v1", "v1", "v1"]
    assert gateway.sent[1].content == gateway.sent[2].content == gateway.sent[3].content
    assert gateway.received[-1] == canonical_json(transcript(5))


@pytest.mark.asyncio
async def test_history_rewrites_and_system_changes_keep_what_still_matches():
    gateway = Gateway()
    client, _ = client_for(gateway)
    # Dropping thinking or images rewrites recent messages only.
    rewritten = transcript(9)
    rewritten["messages"][14]["content"] = "[image removed]"
    changed_system = transcript(10, system="New instructions")
    async with client:
        await post(client, transcript(8))
        await post(client, rewritten)
        await post(client, changed_system)
    assert modes(gateway) == ["base", "v1", "v1"]
    assert gateway.received[1:] == [canonical_json(rewritten), canonical_json(changed_system)]
    assert json.loads(gateway.sent[1].content)["cairnly_delta"]["keep"] == [0, 14]
    # The older base shares more: everything but the system message.
    system = json.loads(gateway.sent[2].content)
    assert system["cairnly_delta"]["keep"] == [1, 17]
    assert system["cairnly_delta"]["messages"][0] == {"role": "system", "content": "New instructions"}


@pytest.mark.asyncio
async def test_compaction_that_leaves_little_to_reuse_sends_the_full_body():
    gateway = Gateway()
    client, _ = client_for(gateway)
    compacted = transcript(8)
    compacted["messages"][3:13] = [{"role": "user", "content": "Summary of earlier conversation"}]
    async with client:
        await post(client, transcript(8))
        await post(client, compacted)
        await post(client, {**compacted, "messages": [*compacted["messages"], *transcript(2)["messages"][1:]]})
    assert modes(gateway) == ["base", "base", "v1"]
    assert json.loads(gateway.sent[2].content)["cairnly_delta"]["keep"] == [0, 8]


@pytest.mark.asyncio
async def test_unconfirmed_bases_are_never_used():
    gateway = Gateway()
    gateway.confirm = False
    client, _ = client_for(gateway)
    async with client:
        for steps in (4, 5, 6):
            await post(client, transcript(steps))
    assert modes(gateway) == ["base", "base", "base"]


@pytest.mark.asyncio
async def test_bases_expire_with_the_gateway_ttl():
    gateway = Gateway()
    clock = Clock()
    client, _ = client_for(gateway, clock=clock)
    async with client:
        await post(client, transcript(4))
        clock.now += 560  # within the 600 s TTL less the 30 s margin
        await post(client, transcript(5))
        clock.now += 571  # slid by the read, the new base, then past both
        await post(client, transcript(6))
    assert modes(gateway) == ["base", "v1", "base"]


@pytest.mark.asyncio
async def test_a_turn_after_an_idle_pause_starts_with_an_envelope():
    """Learned support lasts the advertised TTL, not the five minutes it once did."""
    gateway = Gateway()
    clock = Clock()
    client, delta = client_for(gateway, clock=clock)
    async with client:
        await post(client, transcript(4))
        clock.now += 400  # no catalog refresh or response in between
        assert delta.limits() == (600, 8)
        await post(client, transcript(5, trace="turn-2"))
    assert modes(gateway) == ["base", "v1"]
    assert wire_bytes(gateway.sent[1]) * 3 < len(canonical_json(transcript(5, trace="turn-2")))


@pytest.mark.asyncio
async def test_a_cold_start_costs_one_full_upload():
    """Unknown support (Runtime start, expiry): the first full body is kept already."""
    gateway = Gateway()
    clock = Clock()
    client, delta = client_for(gateway, clock=clock)
    delta.update(None)
    async with client:
        await post(client, transcript(4))
        await post(client, transcript(5))
        clock.now += 601  # support and every base expired
        assert delta.limits() is None
        await post(client, transcript(6, trace="turn-2"))
        await post(client, transcript(7, trace="turn-2"))
    assert modes(gateway) == ["base", "v1", "base", "v1"]
    assert gateway.received[-1] == canonical_json(transcript(7, trace="turn-2"))


@pytest.mark.asyncio
async def test_bases_kept_while_support_was_unknown_follow_the_gateways_count():
    gateway = Gateway()
    client, delta = client_for(gateway)
    async with client:
        for steps in (4, 5, 6):
            await post(client, transcript(steps))
        delta.update(None)  # e.g. a failed catalog refresh
        gateway.max_bases = 2
        await post(client, transcript(7))
        assert len(client._transport._bases) == 2
        await post(client, transcript(8))
    assert modes(gateway) == ["base", "v1", "v1", "base", "v1"]
    assert json.loads(gateway.sent[-1].content)["cairnly_delta"]["base"] == body_sha256(
        canonical_json(transcript(7))
    )


@pytest.mark.asyncio
async def test_rejected_delta_falls_back_and_pauses_deltas():
    gateway = Gateway()
    client, _ = client_for(gateway)
    async with client:
        await post(client, transcript(4))
        gateway.bases = dict.fromkeys(gateway.bases, b'{"messages":[]}')  # hash mismatch
        await post(client, transcript(5))
        await post(client, transcript(6))
    assert modes(gateway) == ["base", "v1", "base", None]
    assert gateway.received[1:] == [canonical_json(transcript(5)), canonical_json(transcript(6))]


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["disabled", "switched_off", "small", "spelling"])
async def test_requests_stay_unchanged_without_a_usable_delta(case):
    gateway = Gateway(advertise=case != "disabled")
    client, delta = client_for(gateway, enabled=case != "switched_off")
    if case == "disabled":
        delta.update_from_header("disabled")  # the last response's answer
    value = transcript(1, tool_output=1) if case == "small" else transcript(4)
    body = canonical_json(value)
    if case == "spelling":
        body = json.dumps(value).encode()  # spaces after separators, ASCII escapes
    async with client:
        for _ in range(2):
            await client.post(ENDPOINT, content=body, headers=HEADERS)
    assert modes(gateway) == [None, None]
    assert gateway.received == [body, body]
    assert gateway.bases == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("advertise", [None, False])
async def test_a_gateway_without_deltas_gets_unchanged_full_bodies(advertise):
    """While support is unknown, full bodies ask to be kept; a gateway without deltas ignores that."""
    gateway = Gateway(advertise=advertise)
    client, delta = client_for(gateway)
    delta.update(None)
    body = canonical_json(transcript(4))
    async with client:
        for _ in range(2):
            await client.post(ENDPOINT, content=body, headers=HEADERS)
    # Only an explicit "disabled" stops the asking.
    assert modes(gateway) == ["base", "base" if advertise is None else None]
    assert gateway.received == [body, body]
    assert gateway.bases == {}
    assert delta.limits() is None


@pytest.mark.asyncio
@pytest.mark.parametrize("budget", [LlmRequestAttemptBudget(replay_safe=False), LlmRequestAttemptBudget(attempts=4)])
async def test_no_envelope_when_the_budget_cannot_afford_a_resend(budget):
    gateway = Gateway()
    client, _ = client_for(gateway)
    async with client:
        await post(client, transcript(4))
        with bind_llm_attempt_budget(budget):
            await post(client, transcript(5))
        await post(client, transcript(6))
    # The full body is still kept, so the next step can build on it.
    assert modes(gateway) == ["base", "base", "v1"]
    assert json.loads(gateway.sent[2].content)["cairnly_delta"]["base"] == body_sha256(canonical_json(transcript(5)))


@pytest.mark.asyncio
async def test_response_header_turns_support_on_and_off():
    from local_runtime.gateway.request_delta import GatewayDeltaPolicy

    clock = Clock()
    policy = GatewayDeltaPolicy(clock=clock)
    assert policy.limits() is None and policy.keeps_bases()
    policy.update_from_header("v1; ttl_seconds=1800; max_bases=20")
    assert policy.limits() == (1800, 8)
    clock.now += 1799
    assert policy.limits() == (1800, 8)
    clock.now += 1
    assert policy.limits() is None and policy.keeps_bases()
    for value in (None, "disabled", "v2; ttl_seconds=600; max_bases=8", "v1; ttl_seconds=x", "v1; ttl_seconds=600"):
        policy.update_from_header("v1; ttl_seconds=600; max_bases=4")
        policy.update_from_header(value)
        assert policy.limits() is None, value
        assert policy.keeps_bases() is (value != "disabled"), value
    policy.update_from_header("v1; ttl_seconds=600; max_bases=4")
    assert policy.keeps_bases() and policy.limits() == (600, 4)


@pytest.mark.asyncio
async def test_non_gateway_requests_pass_through():
    gateway = Gateway()
    client, _ = client_for(gateway)
    body = canonical_json(transcript(4))
    async with client:
        await client.post("https://other.test/llm/v1/chat/completions", content=body, headers=HEADERS)
        await client.post("https://gateway.test/llm/v1/models", content=body, headers=HEADERS)
    assert modes(gateway) == [None, None]


@pytest.mark.asyncio
async def test_retries_cannot_spend_the_attempt_a_full_resend_needs():
    """CR-002: four 503s and then delta_base_missing must still reach a full body."""
    from local_runtime.llm.retry_transport import (
        LlmHttpRetryExhaustedEvent,
        observe_llm_http_retries,
    )

    gateway = Gateway()
    client, _ = client_for(gateway)
    events = []

    async def observe(event):
        events.append(event)

    async with client:
        await post(client, transcript(4))
        gateway.bases.clear()  # the envelope will meet delta_base_missing
        gateway.statuses = [503, 503, 503]
        budget = LlmRequestAttemptBudget()
        with bind_llm_attempt_budget(budget), observe_llm_http_retries(observe):
            await post(client, transcript(5))
    assert modes(gateway) == ["base", "v1", "v1", "v1", "v1", "base"]
    assert budget.attempts == 5 and budget.held_back == 0
    assert gateway.received[-1] == canonical_json(transcript(5))
    assert not any(isinstance(event, LlmHttpRetryExhaustedEvent) for event in events)


@pytest.mark.asyncio
async def test_envelope_retries_ending_in_transient_failures_leave_the_last_try_to_the_full_body():
    gateway = Gateway()
    client, _ = client_for(gateway)
    async with client:
        await post(client, transcript(4))
        gateway.statuses = [503, 503, 503, 503]
        budget = LlmRequestAttemptBudget()
        with bind_llm_attempt_budget(budget):
            await post(client, transcript(5))
    assert modes(gateway) == ["base", "v1", "v1", "v1", "v1", "base"]
    assert budget.attempts == 5
    assert gateway.received[-1] == canonical_json(transcript(5))


@pytest.mark.asyncio
async def test_a_gateway_that_stays_down_gets_five_tries_and_one_exhaustion_signal():
    from local_runtime.llm.retry_transport import (
        LlmHttpRetryExhaustedEvent,
        observe_llm_http_retries,
    )

    gateway = Gateway()
    client, _ = client_for(gateway)
    events = []

    async def observe(event):
        events.append(event)

    async with client:
        await post(client, transcript(4))
        gateway.statuses = [503] * 5
        budget = LlmRequestAttemptBudget()
        with bind_llm_attempt_budget(budget), observe_llm_http_retries(observe):
            with pytest.raises(httpx2.HTTPStatusError):
                await client.post(ENDPOINT, content=canonical_json(transcript(5)), headers=HEADERS)
    assert modes(gateway)[1:] == ["v1", "v1", "v1", "v1", "base"]
    assert budget.attempts == 5 and budget.held_back == 0
    assert sum(isinstance(event, LlmHttpRetryExhaustedEvent) for event in events) == 1


@pytest.mark.asyncio
async def test_an_old_replica_rejecting_an_envelope_gets_the_full_body_once():
    """CR-003: mixed rollout; a pre-delta replica answers an envelope with 422."""
    gateway = Gateway()
    client, delta = client_for(gateway)
    async with client:
        await post(client, transcript(4))  # learned and stored on a new replica
        gateway.old_replica, gateway.advertise = True, None  # the next request lands on an old one
        budget = LlmRequestAttemptBudget()
        with bind_llm_attempt_budget(budget):
            await post(client, transcript(5))
        await post(client, transcript(6))
    # Full bodies keep asking for a base, which the old replica ignores.
    assert modes(gateway) == ["base", "v1", "base", "base"]
    assert gateway.sent[1].headers.get(DELTA_HEADER) == "v1"
    assert gateway.received[-2:] == [canonical_json(transcript(5)), canonical_json(transcript(6))]
    assert budget.attempts == 2
    assert delta.limits() is None  # no envelopes until a replica advertises support again


@pytest.mark.asyncio
async def test_a_new_replicas_own_422_is_not_mistaken_for_an_old_one():
    gateway = Gateway()
    client, _ = client_for(gateway)
    async with client:
        await post(client, transcript(4))
        gateway.statuses = [422]  # carries the capability header, like every new-replica response
        response = await client.post(ENDPOINT, content=canonical_json(transcript(5)), headers=HEADERS)
    assert response.status_code == 422
    assert modes(gateway) == ["base", "v1"]


def envelope_base(request):
    return json.loads(request.content)["cairnly_delta"]["base"]


def sha(value):
    return body_sha256(canonical_json(value))


@pytest.mark.asyncio
async def test_a_v2_gateway_keeps_bodies_without_being_asked():
    gateway = Gateway(cache=True)
    client, delta = client_for(gateway, cache=True)
    async with client:
        for steps in (4, 5, 6):
            await post(client, transcript(steps))
    assert delta.per_conversation()
    assert modes(gateway) == [None, "v1", "v1"]
    assert gateway.received == [canonical_json(transcript(n)) for n in (4, 5, 6)]


@pytest.mark.asyncio
async def test_parallel_conversations_each_build_on_their_own_latest_body():
    """Chats and subagents interleaved: no conversation's base pushes out another's."""
    gateway = Gateway(cache=True)
    client, _ = client_for(gateway, cache=True)
    chats = "abcdefghij"
    async with client:
        for steps in (3, 4, 5):
            for chat in chats:
                await post(client, transcript(steps, chat=chat))
    envelopes = [request for request in gateway.sent if request.headers.get(DELTA_HEADER) == "v1"]
    assert len(envelopes) == 2 * len(chats)
    expected = [sha(transcript(steps, chat=chat)) for steps in (3, 4) for chat in chats]
    assert [envelope_base(request) for request in envelopes] == expected
    assert all(request.headers.get(DELTA_HEADER) != "base" for request in gateway.sent)


@pytest.mark.asyncio
@pytest.mark.parametrize("delay_point", ["before_save", "before_confirmation"])
async def test_out_of_order_saves_and_confirmations_keep_same_chat_deltas_usable(delay_point):
    import asyncio

    gateway = Gateway(cache=True)
    older, newer = transcript(4), transcript(5)
    older_body = canonical_json(older)
    older_started, release_older = asyncio.Event(), asyncio.Event()

    async def delayed_gateway(request):
        body = request.content
        if request.headers.get("content-encoding") == "gzip":
            body = gzip.decompress(body)
        if body != older_body:
            return gateway(request)
        response = gateway(request) if delay_point == "before_confirmation" else None
        older_started.set()
        await release_older.wait()
        return response if response is not None else gateway(request)

    client, _ = client_for(delayed_gateway, cache=True)
    async with client:
        pending = asyncio.create_task(post(client, older, conversation="same-chat"))
        try:
            async with asyncio.timeout(10):
                await older_started.wait()
                await post(client, newer, conversation="same-chat")
                assert not pending.done()
                release_older.set()
                await pending
                await post(client, transcript(6), conversation="same-chat")
                await post(client, transcript(7), conversation="same-chat")
        finally:
            release_older.set()
            await asyncio.gather(pending, return_exceptions=True)

    first_two = [newer, older] if delay_point == "before_save" else [older, newer]
    assert gateway.received == [canonical_json(value) for value in [*first_two, transcript(6), transcript(7)]]
    assert modes(gateway) == [None, None, "v1", "v1"]  # No hidden 409/full-body resend.


@pytest.mark.asyncio
async def test_a_conversation_id_keeps_chats_that_open_alike_apart():
    gateway = Gateway(cache=True)
    client, _ = client_for(gateway, cache=True)
    first, second = transcript(4, chat="x"), transcript(4, chat="x", system="Another chat")
    async with client:
        await post(client, first, conversation="chat-1")
        await post(client, second, conversation="chat-2")
        await post(client, transcript(5, chat="x"), conversation="chat-1")
    assert envelope_base(gateway.sent[-1]) == sha(first)


@pytest.mark.asyncio
async def test_a_v2_lost_base_resends_the_full_body_unasked():
    gateway = Gateway(cache=True)
    client, _ = client_for(gateway, cache=True)
    async with client:
        await post(client, transcript(4))
        gateway.bases.clear()
        await post(client, transcript(5))
        await post(client, transcript(6))
    assert modes(gateway) == [None, "v1", None, "v1"]
    assert envelope_base(gateway.sent[-1]) == sha(transcript(5))


@pytest.mark.asyncio
@pytest.mark.parametrize("trimmed", [False, True])
async def test_late_missing_base_does_not_forget_a_new_confirmation_for_another_chat(trimmed):
    import asyncio

    gateway = Gateway(cache=True)
    gateway.max_bases = 1 if trimmed else 8
    started, release = asyncio.Event(), asyncio.Event()

    async def delayed_miss(request):
        if request.headers.get(DELTA_CONVERSATION_HEADER) == "old" and request.headers.get(DELTA_HEADER) == "v1":
            started.set()
            await release.wait()
            return httpx2.Response(409, request=request, headers={
                **gateway.headers(), "X-Cairnly-Error-Type": "delta_base_missing",
            })
        return gateway(request)

    client, policy = client_for(delayed_miss, cache=True)
    shared = transcript(4)
    async with client:
        await post(client, shared, conversation="old")
        await post(client, transcript(4, system="different"), conversation="other")
        pending = asyncio.create_task(post(client, transcript(5), conversation="old"))
        try:
            async with asyncio.timeout(10):
                await started.wait()
                # The old chat holds an in-flight reference, whether or not
                # the digest has since left the v1 working set.
                await post(client, shared, conversation="new")
                gateway.confirm = False
                release.set()
                await pending
        finally:
            release.set()
            await asyncio.gather(pending, return_exceptions=True)
        # A v1 replica can still use the newly confirmed copy after the stale
        # in-flight request has recovered without confirming a replacement.
        gateway.cache, gateway.confirm = False, True
        policy.update({"cairnly_capabilities": DELTA})
        await post(client, transcript(5), conversation="new")
    assert modes(gateway)[-1] == "v1"
    assert envelope_base(gateway.sent[-1]) == sha(shared)
    assert gateway.received[-1] == canonical_json(transcript(5))


@pytest.mark.asyncio
async def test_mixed_rollout_asks_v1_replicas_and_trusts_v2_ones():
    """Proxy rollout: requests alternate between replicas with and without cache v2."""
    gateway = Gateway(cache=True)
    client, delta = client_for(gateway)  # the catalog came from a v1 replica
    async with client:
        await post(client, transcript(4))  # v1 replica, as far as the Runtime knows: asks
        await post(client, transcript(5))  # the v2 answer arrived: no asking
        gateway.cache = False  # a v1 replica answers this one
        await post(client, transcript(6))
        await post(client, transcript(7))
    assert modes(gateway) == ["base", "v1", "v1", "v1"]
    assert not delta.per_conversation()
    for request, previous in zip(gateway.sent[1:], (4, 5, 6), strict=True):
        assert envelope_base(request) == sha(transcript(previous))


@pytest.mark.asyncio
async def test_a_v1_gateway_still_gets_asked_for_full_bodies():
    gateway = Gateway()
    client, delta = client_for(gateway)
    async with client:
        await post(client, transcript(4, chat="a"))
        await post(client, transcript(4, chat="b"))
        await post(client, transcript(5, chat="a"))
    assert not delta.per_conversation()
    assert modes(gateway) == ["base", "base", "v1"]


def test_cache_support_is_learned_with_delta_support():
    from local_runtime.gateway.request_delta import GatewayDeltaPolicy

    policy = GatewayDeltaPolicy()
    policy.update({"cairnly_capabilities": CACHED})
    assert policy.per_conversation()
    policy.update({"cairnly_capabilities": DELTA})
    assert not policy.per_conversation()
    policy.update_from_header("v1; ttl_seconds=600; max_bases=8", "v2")
    assert policy.per_conversation() and policy.limits() == (600, 8)
    policy.update_from_header("v1; ttl_seconds=600; max_bases=8", "v3")
    assert not policy.per_conversation()
    policy.update_from_header("disabled", "v2")
    assert not policy.per_conversation() and not policy.keeps_bases()
    policy.update_from_header("v1; ttl_seconds=600; max_bases=8", "v2")
    policy.enabled = False
    assert not policy.per_conversation()


def test_a_chats_conversation_id_is_stable_and_opaque():
    from local_runtime.gateway.request_delta import delta_conversation_id

    assert delta_conversation_id("chat_1") == delta_conversation_id("chat_1")
    assert delta_conversation_id("chat_1") != delta_conversation_id("chat_2")
    assert "chat_1" not in delta_conversation_id("chat_1")


@pytest.mark.asyncio
async def test_v1_catalog_refresh_does_not_shrink_legacy_retention_on_a_v2_proxy():
    gateway = Gateway(cache=True)
    client, policy = client_for(gateway)
    async with client:
        for n in range(8):
            # Catalog refreshes can still come from an old replica during
            # rollout. Each body has the same opening, but different history.
            policy.update({"cairnly_capabilities": DELTA})
            await post(client, transcript(4, trace=f"rewrite-{n}", tool_output=1000 - n * 100))
        policy.update({"cairnly_capabilities": DELTA})
        await post(client, transcript(5, trace="continued", tool_output=1000))
    assert len(gateway.sent) == 9  # no missing-base response/full resend
    assert envelope_base(gateway.sent[-1]) == sha(transcript(4, trace="rewrite-0"))
    assert gateway.received[-1] == canonical_json(transcript(5, trace="continued"))


@pytest.mark.asyncio
async def test_cache_declaration_changes_with_the_last_catalog_or_response():
    gateway = Gateway(cache=True)
    client, policy = client_for(gateway)
    policy.update(None)
    async with client:
        await post(client, transcript(4))  # unknown: legacy retention
        await post(client, transcript(5))  # v2 response learned
        gateway.cache = False
        await post(client, transcript(6))  # prepared in v2, answered by old pod
        await post(client, transcript(7))  # legacy selection after old answer
        gateway.cache = True
        await post(client, transcript(8))  # still legacy until the v2 answer
        await post(client, transcript(9))  # back to conversation selection
    assert [r.headers.get(DELTA_CACHE_HEADER) for r in gateway.sent] == [
        None, "v2", "v2", None, None, "v2",
    ]
    assert gateway.received == [canonical_json(transcript(n)) for n in range(4, 10)]


@pytest.mark.asyncio
async def test_cache_v2_requests_always_name_their_conversation():
    """Subagents and side calls get a derived name, so the gateway never parses bodies."""
    gateway = Gateway(cache=True)
    client, _ = client_for(gateway, cache=True)
    async with client:
        await post(client, transcript(4, chat="a"))
        await post(client, transcript(4, chat="b"), conversation="chat-1")
        await post(client, transcript(5, chat="a"))
    names = [request.headers.get(DELTA_CONVERSATION_HEADER) for request in gateway.sent]
    derived = conversation_slot(transcript(4, chat="a")["messages"])
    assert names == [derived, "chat-1", derived]
    assert envelope_base(gateway.sent[2]) == sha(transcript(4, chat="a"))


@pytest.mark.asyncio
async def test_v1_requests_get_no_conversation_name():
    gateway = Gateway()
    client, _ = client_for(gateway)
    async with client:
        await post(client, transcript(4, chat="a"))
    assert DELTA_CONVERSATION_HEADER not in gateway.sent[0].headers
