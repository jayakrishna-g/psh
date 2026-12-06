"""Cairnly sign-in and sessions, backed by Supabase Auth."""

from .pages import render_message_page, render_sign_in_page
from .supabase import (
    OAUTH_PROVIDERS,
    SupabaseAuthClient,
    SupabaseAuthError,
    jwt_claims,
    new_pkce_pair,
    session_expires_at,
    to_cairnly_user,
)

__all__ = [
    "OAUTH_PROVIDERS",
    "SupabaseAuthClient",
    "SupabaseAuthError",
    "jwt_claims",
    "new_pkce_pair",
    "render_message_page",
    "render_sign_in_page",
    "session_expires_at",
    "to_cairnly_user",
]
