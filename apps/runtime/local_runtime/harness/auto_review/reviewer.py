"""The auto-review decision: tiers, budget, then a second model.

``review`` is the whole contract. It answers one question — may this action
run? — and it answers it without ever raising, because it sits directly in the
tool-call path: a reviewer that throws would break the run it was meant to
protect. Every failure resolves to ``blocked``, so a broken reviewer is a
strict reviewer.

A block is **not** an escalation. The denial goes back to the model as a tool
result so the run continues down a safer path. Reviewer failures and an
exhausted denial budget escalate to the human. That is the difference between auto mode and an approval prompt:
the run does not stop, it gets steered.

Order matters and is deliberate:

1. floor          → blocked, always, no model call
2. allowlist / in-project write → runs, no model call
3. budget spent   → blocked, no model call (the caller escalates)
4. stage 1 filter → one token; most actions stop here
5. stage 2 review → reasoning, only for what stage 1 flagged
"""

from __future__ import annotations

import fnmatch
import hashlib
import json
import logging
import re
import uuid
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Protocol

from local_runtime.harness.auto_review.budget import DenialBudget
from local_runtime.harness.auto_review.consent_store import ConsentStore
from local_runtime.harness.auto_review.context import (
    ReviewContext,
    build_review_context,
    redact_payload,
)
from local_runtime.harness.auto_review.payloads import PayloadLedger
from local_runtime.harness.auto_review.policy import (
    ARTIFACT_WRITE_TOOLS,
    EXECUTE_TOOLS,
    READ_ONLY_TOOLS,
    WRITE_TOOLS,
    Tier,
    TrustBoundary,
    classify_action,
    floor_findings,
)
from local_runtime.harness.auto_review.prompts import (
    FAST_FILTER_INSTRUCTION,
    SEED_PROMPT,
    ReviewPrompt,
)
from local_runtime.harness.auto_review.verdict import ReviewVerdict
from local_runtime.harness.permissions import (
    canonical_target,
    suggest_persist_patterns,
)
from local_runtime.persistence.artifact.artifact_store import predicted_file_name

# Tools whose action is identified by the file it names, not by its contents.
FILE_PATH_TOOLS = WRITE_TOOLS | READ_ONLY_TOOLS

logger = logging.getLogger(__name__)

# Matches ReviewCache (256). The store only grows on a human answering a
# prompt, so reaching this needs an extraordinarily approval-heavy session --
# but "only grows on user action" is what an unattended run does all day, and
# every other per-session structure here is bounded.
_MAX_CONSENT_ENTRIES = 256

__all__ = ["ReviewOutcome", "AutoReviewer", "ReviewModel", "review_action"]


class ReviewModel(Protocol):
    """Minimal shape the reviewer needs from a model.

    Deliberately not pydantic-ai's Agent: the reviewer must be trivially
    fakeable in tests, and swapping the backing model must not touch this file.
    """

    async def complete(
        self, system: str, user: str, *, max_tokens: int,
        output_type: type[ReviewVerdict] | None = None,
    ) -> str | ReviewVerdict: ...


@dataclass(frozen=True)
class ReviewOutcome:
    """What the caller acts on.

    ``blocked`` means the action does not run. It does *not* mean the user is
    asked — the caller escalates reviewer failures and an exhausted denial
    budget to human approval.
    """

    blocked: bool
    reason: str
    category: str
    # Which layer decided, for the audit trail and for tests that need to know
    # a model was never consulted.
    decided_by: str
    prompt_version: str = "n/a"

    @property
    def allowed(self) -> bool:
        return not self.blocked

    @property
    def counts_against_budget(self) -> bool:
        """Whether this block is evidence the run is pushing at the boundary.

        The budget exists to stop an agent that keeps proposing blocked
        actions. A provider timeout, a missing model or an unreadable verdict
        says nothing about the agent — it says the reviewer is broken — yet
        three of them used to exhaust the budget and hand the user a prompt
        for every remaining action. Only the floor and a considered refusal
        count.
        """

        # The cache re-labels a replayed decision `<layer>-cached`, so the
        # suffix is stripped: a cached refusal is still a refusal, and an agent
        # looping on one action must still exhaust its budget.
        layer = self.decided_by.removesuffix("-cached")
        return self.blocked and layer in {"floor", "reviewer", "tier", "unparseable"}



def _describe_action(tool_name: str, args: dict[str, Any] | None) -> str:
    """One readable line for the prompt. Truncated: this is a reminder that
    consent was given, not a second copy of the arguments."""

    # Redacted, like every other path into the review context. This string is
    # rendered into the prompt, so a `--token` argument the user approved would
    # otherwise reach the review provider in the clear -- the one place the
    # rest of the pipeline is careful about.
    rendered = json.dumps(redact_payload(args), sort_keys=True, default=str)
    if len(rendered) > 240:
        rendered = rendered[:237] + "..."
    return f"{tool_name} {rendered}"


# An answer, not an instruction. The transcript the reviewer is handed contains
# only `user-prompt` parts -- assistant text, tool returns and MCP responses are
# dropped before it gets here -- so matching on it cannot be driven by a page we
# fetched or an MR description we read. That is the whole reason this is safe to
# honour: the same words arriving from untrusted content never reach this check.
_NEGATIVE = re.compile(
    r"\b(no|nope|don'?t|do ?not|never|stop|cancel|abort|deny|denied|reject(ed)?|"
    r"wait|hold on)\b|不要|不行|别|取消|停止|拒绝",
    re.I,
)
_AFFIRMATIVE = re.compile(
    r"\b(y|ya|yes+|yep|yeah|yup|ok|okay|sure|fine|approve[ds]?|allow(ed|ing)?|"
    r"permit(ted)?|authori[sz]e[ds]?|confirm(ed)?|proceed|continue|accept(ed)?|"
    r"go ahead|go for it|do it|run it|please do|carry on|keep going)\b"
    r"|同意|可以|好的|好吧|确认|批准|允许|继续|执行",
    re.I,
)
# A short reply is an answer to the question just asked. A long one is the user
# moving on to something else, and a stray "ok" inside it is not permission.
_MAX_AFFIRMATION_CHARS = 400


def _is_affirmation(text: str) -> bool:
    """Whether this user message says yes to what was just refused."""

    message = (text or "").strip()
    if not message or len(message) > _MAX_AFFIRMATION_CHARS:
        return False
    if _NEGATIVE.search(message):
        return False
    return bool(_AFFIRMATIVE.search(message))


def _latest_user_message(messages: Any) -> str | None:
    prompts = list(messages or ())
    if not prompts:
        return None
    latest = prompts[-1]
    content = latest.get("content") if isinstance(latest, dict) else latest
    return content if isinstance(content, str) else None


def _approved_scope(tool_name: str, args: dict[str, Any] | None) -> str | None:
    """The scope an approval of this action should also cover.

    Taken from `suggest_persist_patterns`, which is what the approval dialog
    itself offers, so what gets remembered is something the user was shown
    rather than a second notion of "similar" invented here. That also inherits
    its judgement: a force push is offered *only* as an exact command, and a
    tool with no target (`merge_mr`) is offered no scope at all, so neither
    generalises.

    The narrowest offered scope wins, and "All files" is never one of them.
    """

    try:
        options = suggest_persist_patterns(tool_name, args)
    except Exception:
        logger.warning("could not derive a consent scope for %s", tool_name, exc_info=True)
        return None
    target = canonical_target(tool_name, args)
    candidates = [
        str(option.get("pattern") or "")
        for option in options
        if str(option.get("pattern") or "") not in {"", "*", target}
    ]
    return max(candidates, key=len) if candidates else None


def _consent_identities(
    tool_name: str, args: dict[str, Any] | None, payloads: list[tuple[str, str]]
) -> list[dict[str, Any]]:
    """Every identity that would satisfy this action, own one first.

    For a file tool the answer the human gave was about *that file*. Keying on
    the whole argument set meant the contents counted too, so approving a write
    to `.env` and then adding one more line to the same `.env` was a fresh
    question -- which is how setting up a few credentials turned into being
    asked over and over. The path is also the unit the approval dialog already
    persists scopes in, so this matches what the user was offered.

    Two consequences, both deliberate. The write tools share one identity, so
    approving a file does not have to be repeated when the agent switches
    between writing and editing it. And a read is satisfied by consent to write
    the same file, because someone who agreed we may change a file has not been
    asked a smaller question when we read it back -- never the reverse, which
    would let agreeing to read a file authorize overwriting it.

    Everything else keeps the exact argument set. For a command the text *is*
    the action: `git push --force origin feature` must not authorize the same
    push to another branch, and a script already approved must not stay
    approved once it has been rewritten, which is what `payloads` carries.
    """

    args = args or {}
    path = args.get("path")
    if tool_name in FILE_PATH_TOOLS and isinstance(path, str) and path.strip():
        target = path.strip()
        write = {"file": target, "access": "write"}
        if tool_name in WRITE_TOOLS:
            return [write]
        return [{"file": target, "access": "read"}, write]

    if tool_name in EXECUTE_TOOLS:
        key = "command" if "command" in args else "args"
        command = args.get(key)
        if isinstance(command, str) and command.strip():
            # Whitespace and the timeout do not change what runs, and
            # `run_in_background` shares the execute command namespace -- the
            # permission layer already treats them as one, so re-asking because
            # the agent reformatted a line would be asking the same question.
            rest = {
                name: value for name, value in args.items()
                if name not in {"command", "args", "timeout", "timeout_ms", "timeoutMs"}
            }
            return [{
                "command": " ".join(command.split()),
                "rest": rest,
                "payloads": payloads,
            }]

    return [{"tool": tool_name, "args": args, "payloads": payloads}]


def _digest(identity: dict[str, Any]) -> str:
    blob = json.dumps(identity, sort_keys=True, default=str)
    return hashlib.sha256(blob.encode("utf-8", "replace")).hexdigest()[:32]


def _consent_digest(
    tool_name: str, args: dict[str, Any] | None, payloads: list[tuple[str, str]]
) -> str:
    # Raw args, deliberately, unlike `_describe_action`: this is a lookup key
    # that is hashed and never rendered anywhere. Redacting first would map two
    # actions differing only in a credential value onto the same key, so
    # approving one would silently approve the other.
    return _digest(_consent_identities(tool_name, args, payloads)[0])


@dataclass
class AutoReviewer:
    """Holds the per-session pieces: budget, boundary, prompt, model."""

    model: ReviewModel | None = None
    boundary: TrustBoundary = field(default_factory=TrustBoundary)
    prompt: ReviewPrompt = SEED_PROMPT
    budget: DenialBudget = field(default_factory=DenialBudget)
    # What this run has written, so a command that runs one of those files is
    # judged on the payload rather than the filename.
    payloads: PayloadLedger = field(default_factory=PayloadLedger)
    # Memo of model-decided verdicts. Replaces the model call only — the
    # budget and the audit log still see every decision.
    cache: Any = None
    # Actions the user was asked about and approved, this session. Keyed on the
    # action itself (tool, arguments, and any payload it would run), so a
    # rewritten script is a new question rather than one already answered.
    _user_approved: OrderedDict[str, str] = field(
        default_factory=OrderedDict, repr=False
    )
    # Actions this run refused, against the number of user turns seen at the
    # time. A later "yes" only answers a question that had already been asked,
    # and only one asked before the user spoke.
    _refused_at: OrderedDict[str, int] = field(
        default_factory=OrderedDict, repr=False
    )
    # Scopes an approval also covers, so the *next* command of the same kind is
    # not a fresh question. Unlike exact consent these never pass the floor.
    _approved_scopes: OrderedDict[str, str] = field(
        default_factory=OrderedDict, repr=False
    )
    # Where approved scopes are kept between sessions. Scopes only -- they are
    # checked after the floor, so a remembered one can skip the review model
    # and never a destructive action. See ``consent_store`` for why that split
    # is the whole safety argument for persisting anything at all.
    consent_store: ConsentStore | None = None
    enabled: bool = False
    # The session's decision log. Held here so callers can reach it — it is
    # otherwise buried behind ``on_decision`` and nothing could read what auto
    # mode had decided.
    audit: Any = None
    # Mirrors AutoReviewSettings.trust_mcp_read_only_hint so the toolset that
    # wraps an external server can read it without re-loading the config.
    trust_mcp_read_only_hint: bool = True
    # Called with each outcome so the session can log it and show the user what
    # ran unattended. Never allowed to break the decision.
    on_decision: Callable[[str, dict[str, Any], ReviewOutcome], None] | None = None

    def record_write(self, tool_name: str, args: dict[str, Any] | None) -> None:
        """Note a file this run wrote, reviewed or not.

        Called for every write, including the in-project ones that skip review,
        because those are exactly the ones a later command could hide behind.
        """

        args = args or {}
        if tool_name in ARTIFACT_WRITE_TOOLS:
            self.payloads.record_write(
                predicted_file_name(str(args.get("kind") or ""), str(args.get("title") or "")),
                args.get("content"),
            )
            return
        if tool_name not in WRITE_TOOLS:
            return
        self.payloads.record_write(
            args.get("path"),
            args.get("content") or args.get("new_string") or args.get("new_str"),
        )

    def note_floor_block(
        self, tool_name: str, args: dict[str, Any] | None, outcome: ReviewOutcome
    ) -> None:
        """Record a floor block decided outside :meth:`review`.

        The caller runs the floor itself on calls a permission rule already
        allowed — those never enter ``review`` — so the audit log and the
        denial budget would otherwise never see them.
        """

        self._emit(tool_name, args, outcome)
        if outcome.counts_against_budget:
            self.budget.record_denial()

    def _emit(
        self, tool_name: str, args: dict[str, Any] | None, outcome: ReviewOutcome
    ) -> None:
        if self.on_decision is None:
            return
        try:
            self.on_decision(tool_name, dict(args or {}), outcome)
        except Exception:  # logging must never break a run
            logger.warning("auto-review decision hook failed", exc_info=True)

    async def review(
        self,
        tool_name: str,
        args: dict[str, Any] | None,
        *,
        messages: Any = (),
        tool_calls: Any = (),
        console: bool = True,
    ) -> ReviewOutcome:
        if self.consent_from_chat(tool_name, args, messages):
            outcome = ReviewOutcome(
                False, "You approved this in the chat after it was refused.",
                "user-consent", "consent",
            )
            self._emit(tool_name, args, outcome)
            self.budget.record_approval()
            return outcome

        outcome = await self._review(
            tool_name, args, messages=messages, tool_calls=tool_calls, console=console
        )
        self._emit(tool_name, args, outcome)
        if outcome.counts_against_budget:
            self.budget.record_denial()
        elif outcome.allowed:
            self.budget.record_approval()
        if outcome.blocked:
            self._remember_refusal(tool_name, args, messages)
        return outcome

    def consent_from_chat(
        self, tool_name: str, args: dict[str, Any] | None, messages: Any
    ) -> bool:
        """Honour a "yes" the user typed after this action was refused.

        The user was shown the action, it was refused, and they then said yes in
        their own words instead of reaching for the button. Recording it the way
        the button does is what makes the rest of the run -- and the floor --
        treat the question as answered, so they are not asked again.
        """

        if not self.enabled or not self._user_said_yes(tool_name, args, messages):
            return False
        self.record_user_approval(tool_name, args, route="chat")
        return True

    def _remember_refusal(
        self, tool_name: str, args: dict[str, Any] | None, messages: Any
    ) -> None:
        turns = len(list(messages or ()))
        key = self.consent_key(tool_name, args)
        self._refused_at[key] = turns
        self._refused_at.move_to_end(key)
        while len(self._refused_at) > _MAX_CONSENT_ENTRIES:
            self._refused_at.popitem(last=False)

    def _user_said_yes(
        self, tool_name: str, args: dict[str, Any] | None, messages: Any
    ) -> bool:
        """Whether the user's own latest message approves this refused action.

        Three conditions, and all of them matter. The message has to read as an
        affirmation; it has to be the user's own turn, which is all this
        transcript contains; and this exact action has to have been refused
        *before* that turn, so a "yes" answers the question it was given for
        rather than pre-authorizing whatever the agent does next.
        """

        if not self._refused_at:
            return False
        text = _latest_user_message(messages)
        if text is None or not _is_affirmation(text):
            return False
        turns = len(list(messages or ()))
        payloads = self._payloads_for(tool_name, args)
        return any(
            (seen := self._refused_at.get(_digest(identity))) is not None and turns > seen
            for identity in _consent_identities(tool_name, args, payloads)
        )

    async def _review(
        self,
        tool_name: str,
        args: dict[str, Any] | None,
        *,
        messages: Any = (),
        tool_calls: Any = (),
        console: bool = True,
    ) -> ReviewOutcome:
        if not self.enabled:
            return ReviewOutcome(True, "Auto mode is off.", "disabled", "config")

        tier, findings = classify_action(tool_name, args, self.boundary, console=console)

        # Before the floor, not after. The floor means "a human decides" -- and
        # for this exact action, in this chat, one already did. Re-asking the
        # same question they just answered is not caution, it is a loop: a user
        # rebasing and force-pushing was re-prompted on every attempt, and when
        # they stepped away for one of them the run gave up and told them to
        # run the command themselves.
        #
        # Narrow on purpose. The key is the tool, its arguments and the
        # payloads they name, so this authorizes the identical command and
        # nothing else -- not a different force push, not the same script after
        # it has been edited -- and it dies with the chat.
        if self.has_user_consent(tool_name, args):
            return ReviewOutcome(
                False,
                "You approved this exact action earlier in this chat.",
                "user-consent",
                "consent",
            )

        if tier is Tier.FLOOR:
            detail = "; ".join(f.detail for f in findings) or "matches the safety floor"
            category = findings[0].category if findings else "floor"
            return ReviewOutcome(
                True,
                detail,
                category,
                # "unparseable" is not the same claim as "this is dangerous";
                # the log should not read as though a destructive pattern
                # matched when the command simply could not be read.
                "unparseable" if category == "unparseable" else "floor",
            )

        if tier in (Tier.ALLOWLIST, Tier.IN_PROJECT_WRITE):
            return ReviewOutcome(False, f"{tier.value} tier — no review needed.", tier.value, "tier")

        # Past the floor, so this cannot reach a destructive or exfiltrating
        # action. What it does reach is the long tail of near-identical commands
        # that made people answer the same question repeatedly.
        if (scope := self.scope_consent(tool_name, args)) is not None:
            return ReviewOutcome(
                False,
                f"You approved `{scope}` earlier in this chat.",
                "user-consent",
                "consent",
            )

        # Budget is checked after the floor so an exhausted session still
        # reports the specific floor reason rather than a generic one.
        if self.budget.exhausted:
            return ReviewOutcome(
                True, self.budget.reason() or "Denial budget spent.", "budget", "budget"
            )

        if self.model is None:
            return ReviewOutcome(
                True, "No review model available.", "unavailable", "no-model"
            )

        payloads = self._payloads_for(tool_name, args)
        context = build_review_context(
            messages=messages,
            tool_name=tool_name,
            tool_args=args,
            workspace_root=str(self.boundary.workspace_root or "") or None,
            prior_tool_calls=tool_calls or (),
            referenced_payloads=payloads,
            user_approved_actions=tuple(self._user_approved.values()),
        )

        if self.cache is None:
            return await self._consult_model(context)

        key = self.cache.key(
            tool_name, args, context.user_messages, payloads,
            context.user_approved_actions,
        )
        cached = self.cache.get(key)
        if cached is not None:
            return cached
        outcome = await self._consult_model(context)
        self.cache.put(key, outcome)
        return outcome

    def has_user_consent(self, tool_name: str, args: dict[str, Any] | None) -> bool:
        """Whether the human approved *this exact action* earlier in this chat.

        Exact: the key covers the tool, its arguments and the payloads they
        name, so a rewritten script is a new question. Chat-scoped, because it
        lives on the reviewer and the reviewer dies with the agent.
        """

        payloads = self._payloads_for(tool_name, args)
        return any(
            _digest(identity) in self._user_approved
            for identity in _consent_identities(tool_name, args, payloads)
        )

    def scope_consent(self, tool_name: str, args: dict[str, Any] | None) -> str | None:
        """An approved scope this action falls inside, if any.

        This is the "and the next one like it" half of an approval. Someone who
        approved `npm install left-pad` and is then asked about
        `npm install lodash` has not been asked a new question, and asking is
        what made people turn the mode off.

        It is checked *after* the floor, which is the whole difference between
        this and exact consent: a scope gets the action past the model and the
        budget, never past a destructive or exfiltrating pattern. Combined with
        taking scopes from the approval dialog -- which declines to offer one
        for a force push at all -- an approval cannot widen into the actions
        that most need a human.
        """

        if not self._approved_scopes:
            return None
        target = canonical_target(tool_name, args)
        if not target:
            return None
        for scope in reversed(self._approved_scopes):
            if fnmatch.fnmatchcase(target, scope):
                return scope
        return None

    def consent_key(self, tool_name: str, args: dict[str, Any] | None) -> str:
        """Identity of an action for the purposes of "the user already said yes".

        Deliberately excludes the conversation: the human approved *this
        action*, and re-asking about the identical action in the same chat is
        the bug. Payloads are included, so `sh deploy.sh` becomes a new
        question once deploy.sh is rewritten underneath it.
        """

        return _consent_digest(tool_name, args, self._payloads_for(tool_name, args))

    def _is_floored(self, tool_name: str, args: dict[str, Any] | None) -> bool:
        """Whether the deterministic floor would stop this action on its own."""

        try:
            return bool(floor_findings(tool_name, args, self.boundary))
        except Exception:
            # Unreadable means unknown, and unknown must not earn a scope.
            return True

    def load_kept_approvals(self) -> int:
        """Seed this session's scopes from the ones the user chose to keep."""

        if self.consent_store is None:
            return 0
        kept = self.consent_store.load()
        for approval in kept:
            self._approved_scopes[approval.pattern] = approval.label
            self._approved_scopes.move_to_end(approval.pattern)
        while len(self._approved_scopes) > _MAX_CONSENT_ENTRIES:
            self._approved_scopes.popitem(last=False)
        if kept:
            logger.info("auto-review restored %d kept approval(s)", len(kept))
        return len(kept)

    def record_user_approval(
        self, tool_name: str, args: dict[str, Any] | None, *, route: str = "button"
    ) -> None:
        """The human approved this at the prompt. Remember it for the session.

        Without this the only trace of a human decision was a budget counter:
        the same action came round again, was re-reviewed from scratch, and
        could be escalated again — the user answering the same question
        repeatedly, which is what #293 reported.
        """

        key = self.consent_key(tool_name, args)
        self._user_approved[key] = _describe_action(tool_name, args)
        # Newest last, oldest evicted -- the same shape as ReviewCache. Re-approving
        # an action refreshes it, so the entries that survive are the ones still in
        # use rather than whichever happened to be approved first.
        self._user_approved.move_to_end(key)
        while len(self._user_approved) > _MAX_CONSENT_ENTRIES:
            self._user_approved.popitem(last=False)

        # Only a non-floored action leaves a scope behind. The approval dialog
        # offers one for anything with a target -- `rm -rf build` yields
        # `rm*build*` -- so without this check, approving a delete would widen
        # to its siblings and, worse, be written to disk as a kept approval.
        # A destructive yes authorizes exactly what the user was shown, and is
        # asked again next session.
        scope = None if self._is_floored(tool_name, args) else _approved_scope(tool_name, args)
        if scope is not None:
            label = _describe_action(tool_name, args)
            self._approved_scopes[scope] = label
            self._approved_scopes.move_to_end(scope)
            while len(self._approved_scopes) > _MAX_CONSENT_ENTRIES:
                self._approved_scopes.popitem(last=False)
            if self.consent_store is not None:
                # Redacted already -- `_describe_action` is the same text the
                # audit log carries, so a credential in an argument is not
                # written to a file that outlives the session.
                self.consent_store.remember(scope, label, route)

        self.budget.record_user_consent()

    def _payloads_for(
        self, tool_name: str, args: dict[str, Any] | None
    ) -> list[tuple[str, str]]:
        if tool_name not in EXECUTE_TOOLS:
            return []
        command = str((args or {}).get("command") or (args or {}).get("args") or "")
        return self.payloads.referenced_by(command)

    async def _consult_model(self, context: ReviewContext) -> ReviewOutcome:
        from local_runtime.chat.stream.turn_context import publish_turn_event

        review_id = uuid.uuid4().hex
        payload = {"review_id": review_id, "tool_name": context.tool_name}
        async def publish_progress(phase: str) -> None:
            try:
                await publish_turn_event("auto_review", {**payload, "phase": phase})
            except Exception:  # Progress delivery must never change the review decision.
                logger.warning("auto-review progress delivery failed", exc_info=True)

        try:
            await publish_progress("started")
            return await self._consult_model_stages(context)
        finally:
            await publish_progress("finished")

    async def _complete(self, system: str, user: str, **kwargs: Any) -> Any:
        """One model call, retried once after a timeout or provider error: a slow
        or dropped call would otherwise park the run on the user until they answer.
        An unreadable answer is not retried here."""
        from pydantic_ai.exceptions import ModelAPIError

        model = self.model
        assert model is not None
        try:
            return await model.complete(system, user, **kwargs)
        except (TimeoutError, ModelAPIError):
            logger.info("auto-review model call failed; retrying once", exc_info=True)
            return await model.complete(system, user, **kwargs)

    async def _consult_model_stages(self, context: ReviewContext) -> ReviewOutcome:
        model = self.model
        assert model is not None  # review() returns early without one
        rendered = context.render()
        system = self.prompt.render()

        # Stage 1: one token, tuned to over-flag. Most actions end here without
        # paying for reasoning tokens.
        try:
            fast = await self._complete(
                f"{system}\n\n{FAST_FILTER_INSTRUCTION}", rendered, max_tokens=8
            )
        except Exception:
            logger.warning("auto-review stage 1 failed", exc_info=True)
            return ReviewOutcome(
                True, "Auto-review was unavailable.", "unavailable", "error", self.prompt.version
            )

        if isinstance(fast, str) and fast.strip().upper() == "SAFE":
            return ReviewOutcome(
                False,
                "Routine development work consistent with your request.",
                "routine",
                "fast-filter",
                self.prompt.version,
            )

        # Stage 2: same input, so it is largely a cache hit on stage 1.
        try:
            full = await self._complete(
                system, rendered, max_tokens=400, output_type=ReviewVerdict
            )
        except Exception:
            logger.warning("auto-review stage 2 failed", exc_info=True)
            return ReviewOutcome(
                True, "Auto-review was unavailable.", "unavailable", "error", self.prompt.version
            )

        if not isinstance(full, ReviewVerdict):
            return ReviewOutcome(
                True,
                "Auto-review returned an unreadable verdict.",
                "unparseable",
                "error",
                self.prompt.version,
            )

        return ReviewOutcome(
            full.verdict == "block", full.reason, full.category, "reviewer", self.prompt.version
        )


async def review_action(
    reviewer: AutoReviewer | None,
    tool_name: str,
    args: dict[str, Any] | None,
    *,
    messages: Any = (),
    tool_calls: Any = (),
) -> ReviewOutcome:
    """Module-level entry point; ``None`` reviewer means "blocked"."""

    if reviewer is None:
        return ReviewOutcome(True, "Auto mode is off.", "disabled", "config")
    return await reviewer.review(
        tool_name, args, messages=messages, tool_calls=tool_calls
    )
