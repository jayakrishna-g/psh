"""Auth routes — sign-in, callback, whoami, logout.

Sign-in uses Supabase Auth's PKCE flow. ``/api/auth/login`` shows the sign-in
choice (GitHub, Google, or an emailed magic link); ``/api/auth/login/start``
creates a PKCE verifier, keeps it here keyed by a random ``state``, and sends
the browser to Supabase (or emails the link). Supabase returns to
``/api/auth/callback?state=...&code=...``, where the code and verifier are
exchanged for a session.

The verifier is kept server-side, not in a cookie: a magic link may be opened
in another browser, and Safari drops SameSite cookies across the provider
redirects.
"""

from __future__ import annotations

import secrets
import time
from typing import Any
from urllib.parse import parse_qs, urlencode

import structlog
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse
from zod_sdk.auth import (
    OAUTH_PROVIDERS,
    SupabaseAuthError,
    new_pkce_pair,
    render_message_page,
    render_sign_in_page,
)

from local_runtime.deps import AuthFacadeDep
from local_runtime.network.failures import (
    connectivity_failure_reason,
    is_network_transport_failure,
)
from local_runtime.schemas.auth import (
    FinalizeAuthScopeRequest,
    FinalizeAuthScopeResponse,
    StagedSessionRequest,
)

logger = structlog.get_logger(__name__)

router = APIRouter(prefix="/api/auth", tags=["auth"])
# Browser navigations cannot carry the daemon's transport bearer token. Only
# these sign-in endpoints are public; session and client APIs stay on router.
browser_router = APIRouter(prefix="/api/auth", tags=["auth"])
#: A magic link stays valid for an hour (supabase/config.toml otp_expiry).
PENDING_LOGIN_MAX_AGE_SECONDS = 60 * 60
MAX_PENDING_LOGINS = 1024
TOKEN_EXCHANGE_NETWORK_MESSAGE = (
    "Zod couldn't reach its sign-in service. Check your network connection and firewall, "
    "then sign in again."
)
TOKEN_EXCHANGE_FAILED_MESSAGE = "The sign-in request could not be completed. Please sign in again."
MISSING_LOGIN_STATE_MESSAGE = "This sign-in link has expired or was already used. Please sign in again."
SIGN_IN_UNCONFIGURED_MESSAGE = "Sign-in is not configured for this runtime (SUPABASE_URL and SUPABASE_ANON_KEY)."

# state -> (PKCE verifier, expiry)
_pending_logins: dict[str, tuple[str, float]] = {}


def _callback_url(request: Request, state: str) -> str:
    return f"{request.url_for('auth_callback')}?{urlencode({'state': state})}"


def _start_url(request: Request) -> str:
    return str(request.url_for("auth_login_start"))


def _new_pending_login() -> tuple[str, str]:
    """Return ``(state, code_challenge)`` and remember the verifier."""
    now = time.time()
    for key, (_, expires_at) in list(_pending_logins.items()):
        if expires_at <= now:
            _pending_logins.pop(key, None)
    while len(_pending_logins) >= MAX_PENDING_LOGINS:
        _pending_logins.pop(next(iter(_pending_logins)))
    state = secrets.token_urlsafe(24)
    verifier, challenge = new_pkce_pair()
    _pending_logins[state] = (verifier, now + PENDING_LOGIN_MAX_AGE_SECONDS)
    return state, challenge


def _pop_pending_login(state: str) -> str | None:
    entry = _pending_logins.pop(state, None)
    if entry is None:
        return None
    verifier, expires_at = entry
    if time.time() > expires_at:
        return None
    return verifier


def _failure_page(message: str, *, status_code: int) -> HTMLResponse:
    return HTMLResponse(
        content=render_message_page(
            title="Sign-in failed",
            message=f"{message} You can close this tab and try again.",
        ),
        status_code=status_code,
    )


# ---------------------------------------------------------------------------
# Last-callback-error short-circuit
# ---------------------------------------------------------------------------
# When the OAuth callback fails (token exchange 401, missing handle, persist
# error), the user sees an HTML error in their browser tab — but the desktop
# is still polling /whoami in the background. Without this, the desktop waits
# the full 5-minute polling budget before reporting "sign-in timed out", even
# though the failure is already known.
#
# We stash the most recent callback error in a module-level dict so the
# polling loop can short-circuit. Cleared on a successful callback or on
# explicit logout.
_last_callback_error: dict[str, Any] | None = None


def _set_last_callback_error(
    message: str,
    *,
    kind: str = "callback_failed",
    reason: str | None = None,
) -> None:
    global _last_callback_error
    _last_callback_error = {
        "kind": kind,
        "message": message,
        "at": time.time(),
    }
    if reason is not None:
        _last_callback_error["reason"] = reason


def _clear_last_callback_error() -> None:
    global _last_callback_error
    _last_callback_error = None


@router.get("/whoami", operation_id="auth_whoami")
async def whoami(auth: AuthFacadeDep, force: bool = False) -> dict[str, Any]:
    if not auth.supabase.configured:
        raise HTTPException(status_code=503, detail=SIGN_IN_UNCONFIGURED_MESSAGE)
    user = await auth.refresh_authenticated_user(force=force)
    if user is None:
        # Surface the most recent callback failure to the polling client so
        # `waitForAuthentication` can short-circuit instead of waiting the
        # full timeout budget.
        detail: Any = "Not authenticated"
        if _last_callback_error is not None:
            detail = {"code": "callback_failed", **_last_callback_error}
        raise HTTPException(status_code=401, detail=detail)
    result = dict(user)
    expires_at = await auth.get_session_expires_at()
    if expires_at is not None:
        result["session_expires_at"] = expires_at
    return result


@router.get("/session-token", operation_id="auth_session_token")
async def session_token(auth: AuthFacadeDep) -> dict[str, str]:
    token = await auth.load_access_token()
    if not token:
        raise HTTPException(status_code=401, detail="Not authenticated")
    return {"session_token": token}


@router.post("/reload-session", operation_id="auth_reload_session")
async def reload_session(auth: AuthFacadeDep) -> dict[str, bool]:
    """Reload auth staged by a trusted local runtime CLI process."""
    await auth.reload_auth_session()
    _clear_last_callback_error()
    return {"ok": True}


@router.post("/stage-session", operation_id="auth_stage_session")
async def stage_session(body: StagedSessionRequest, auth: AuthFacadeDep) -> dict[str, bool]:
    if body.user_id != auth.settings.scope_user_id:
        raise HTTPException(409, "Staged session does not match this Runtime's user scope")
    user = body.payload.get("user")
    if user is not None and (not isinstance(user, dict) or user.get("id") != body.user_id):
        raise HTTPException(409, "Staged payload identity does not match this Runtime's user scope")
    if not auth.access_token_from_payload(body.payload):
        raise HTTPException(400, "Auth payload is missing a session token")
    await auth.save_auth_payload(body.payload)
    _clear_last_callback_error()
    return {"ok": True}


@router.get("/login-url", operation_id="auth_login_url")
async def get_login_url(
    request: Request,
) -> dict[str, str]:
    return {"auth_url": str(request.url_for("auth_login_redirect"))}


@browser_router.get("/login", response_class=HTMLResponse, operation_id="auth_login_redirect")
async def auth_login_redirect(request: Request, auth: AuthFacadeDep) -> HTMLResponse:
    """The sign-in choice: GitHub, Google, or an emailed link."""
    _clear_last_callback_error()
    if not auth.supabase.configured:
        return _failure_page(SIGN_IN_UNCONFIGURED_MESSAGE, status_code=503)
    return HTMLResponse(render_sign_in_page(start_url=_start_url(request)))


@browser_router.get("/login/start", name="auth_login_start", operation_id="auth_login_start")
async def auth_login_start(request: Request, auth: AuthFacadeDep, provider: str) -> RedirectResponse:
    if provider not in OAUTH_PROVIDERS:
        raise HTTPException(status_code=400, detail="Unsupported sign-in provider.")
    if not auth.supabase.configured:
        raise HTTPException(status_code=503, detail=SIGN_IN_UNCONFIGURED_MESSAGE)
    state, challenge = _new_pending_login()
    url = auth.supabase.authorize_url(
        provider=provider,
        redirect_to=_callback_url(request, state),
        code_challenge=challenge,
    )
    return RedirectResponse(url=url, status_code=302)


@browser_router.post("/login/start", response_class=HTMLResponse, operation_id="auth_login_email")
async def auth_login_email(request: Request, auth: AuthFacadeDep) -> HTMLResponse:
    # A plain urlencoded form; parsed here so the runtime needs no multipart dependency.
    fields = parse_qs((await request.body())[:4096].decode("utf-8", "replace"))
    email = (fields.get("email") or [""])[0].strip()
    password = (fields.get("password") or [""])[0]
    intent = (fields.get("intent") or ["magic_link"])[0]

    def form_error(message: str, status_code: int) -> HTMLResponse:
        return HTMLResponse(
            render_sign_in_page(start_url=_start_url(request), error=message),
            status_code=status_code,
        )

    if not email or len(email) > 254:
        return form_error("Enter a valid email address.", 400)
    if intent in {"password", "signup"} and not password:
        return form_error("Enter your password.", 400)
    if not auth.supabase.configured:
        return _failure_page(SIGN_IN_UNCONFIGURED_MESSAGE, status_code=503)
    state: str | None = None
    try:
        if intent == "password":
            session = await auth.supabase.sign_in_with_password(email=email, password=password)
            return await _complete_sign_in(auth, session)
        state, challenge = _new_pending_login()
        if intent == "signup":
            session = await auth.supabase.sign_up_with_password(
                email=email,
                password=password,
                redirect_to=_callback_url(request, state),
                code_challenge=challenge,
            )
            if session is not None:
                _pending_logins.pop(state, None)
                return await _complete_sign_in(auth, session)
            return HTMLResponse(
                render_message_page(
                    title="Confirm your email",
                    message=f"We sent a confirmation link to {email}. Open it to finish creating your Zod account.",
                )
            )
        await auth.supabase.send_magic_link(
            email=email,
            redirect_to=_callback_url(request, state),
            code_challenge=challenge,
        )
    except SupabaseAuthError as exc:
        if state:
            _pending_logins.pop(state, None)
        return form_error(
            exc.message if exc.rejected else TOKEN_EXCHANGE_FAILED_MESSAGE,
            400 if exc.rejected else 502,
        )
    except Exception as exc:
        if state:
            _pending_logins.pop(state, None)
        if not is_network_transport_failure(exc):
            raise
        return form_error(TOKEN_EXCHANGE_NETWORK_MESSAGE, 503)
    return HTMLResponse(
        render_message_page(
            title="Check your email",
            message=f"We sent a sign-in link to {email}. Open it to finish signing in to Zod.",
        )
    )


@browser_router.get(
    "/callback",
    response_class=HTMLResponse,
    name="auth_callback",
    operation_id="auth_callback",
)
async def auth_callback(
    auth: AuthFacadeDep,
    code: str | None = None,
    state: str | None = None,
    error: str | None = None,
    error_description: str | None = None,
) -> HTMLResponse:
    # Consume the pending login on every callback, including error paths.
    verifier = _pop_pending_login(state) if state else None
    if error:
        message = error_description or error
        _set_last_callback_error(message, kind="auth_service_error")
        return _failure_page(message, status_code=400)

    if not code:
        _set_last_callback_error("Missing authorization code.", kind="missing_code")
        return _failure_page("Missing authorization code.", status_code=400)

    if not verifier:
        _set_last_callback_error(MISSING_LOGIN_STATE_MESSAGE, kind="token_exchange_failed")
        return _failure_page(MISSING_LOGIN_STATE_MESSAGE, status_code=400)

    try:
        session = await auth.supabase.exchange_code(auth_code=code, code_verifier=verifier)
    except Exception as exc:
        logger.error("Auth callback token exchange failed", error=str(exc), exc_info=True)
        transport_failure = is_network_transport_failure(exc)
        reason = connectivity_failure_reason(exc) if transport_failure else None
        user_message = TOKEN_EXCHANGE_NETWORK_MESSAGE if transport_failure else TOKEN_EXCHANGE_FAILED_MESSAGE
        _set_last_callback_error(user_message, kind="token_exchange_failed", reason=reason)
        return _failure_page(user_message, status_code=400)

    return await _complete_sign_in(auth, session)


async def _complete_sign_in(auth: Any, session: dict[str, Any]) -> HTMLResponse:
    """Store a new Supabase session and show the signed-in page."""
    payload = auth.payload_from_session(session)
    user = payload.get("user") if isinstance(payload.get("user"), dict) else None
    if not user or not user.get("id"):
        _set_last_callback_error(
            "Sign-in did not return a user.",
            kind="missing_session_token",
        )
        return _failure_page("Sign-in did not return a user.", status_code=502)

    try:
        await auth.save_auth_payload(payload)
    except Exception as exc:
        logger.error("Failed to persist auth state", error=str(exc), exc_info=True)
        _set_last_callback_error(str(exc), kind="persist_failed")
        return _failure_page(str(exc), status_code=500)

    # Successful sign-in — clear any stale error from a previous attempt.
    _clear_last_callback_error()

    display_name = str(user.get("name") or user.get("username") or user.get("email") or "user")
    return HTMLResponse(
        content=render_message_page(
            title="Signed in",
            message=f"Signed in as {display_name}. You can close this tab and return to Zod.",
        )
    )


@router.post("/logout", operation_id="auth_logout")
async def logout(auth: AuthFacadeDep) -> dict[str, bool]:
    await auth.logout()
    _clear_last_callback_error()
    return {"ok": True}


@router.post(
    "/finalize-scope",
    response_model=FinalizeAuthScopeResponse,
    operation_id="auth_finalize_scope",
)
async def finalize_auth_scope(
    auth: AuthFacadeDep,
    body: FinalizeAuthScopeRequest,
) -> FinalizeAuthScopeResponse:
    try:
        finalized = await auth.finalize_authenticated_scope(body.user_id)
    except RuntimeError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return FinalizeAuthScopeResponse.model_validate(finalized)
