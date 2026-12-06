"""The sign-in page shared by the runtime and web-client.

Each client serves it from its own origin and owns the routes it points at:

* ``GET {start_url}?provider=github|google`` starts an OAuth sign-in;
* ``POST {start_url}`` with form fields ``email``, ``password`` and ``intent``:
  ``intent=password`` signs in with the password, ``intent=signup`` creates an
  account with it, and ``intent=magic_link`` (or no intent) emails a sign-in link.

Both keep the PKCE verifier server-side and finish at the client's callback.
"""

from __future__ import annotations

from html import escape
from urllib.parse import urlencode

_PROVIDER_LABELS = {"github": "Continue with GitHub", "google": "Continue with Google"}

_STYLE = """
:root { color-scheme: light dark; --bg: #f7f7f8; --card: #fff; --text: #18181b; --muted: #71717a;
  --border: #e4e4e7; --accent: #18181b; --accent-text: #fff; --error: #b91c1c; }
@media (prefers-color-scheme: dark) { :root { --bg: #0b0b0c; --card: #18181b; --text: #f4f4f5;
  --muted: #a1a1aa; --border: #27272a; --accent: #f4f4f5; --accent-text: #18181b; --error: #f87171; } }
* { box-sizing: border-box; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px;
  background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, -apple-system, sans-serif; }
main { width: 100%; max-width: 360px; background: var(--card); border: 1px solid var(--border);
  border-radius: 12px; padding: 28px 24px; }
h1 { font-size: 20px; margin: 0 0 4px; }
p { margin: 0 0 20px; color: var(--muted); }
a.button, button { display: block; width: 100%; padding: 10px 12px; border-radius: 8px; font: inherit;
  text-align: center; text-decoration: none; cursor: pointer; border: 1px solid var(--border);
  background: transparent; color: var(--text); margin-bottom: 10px; }
button.primary { background: var(--accent); color: var(--accent-text); border-color: var(--accent); }
.divider { text-align: center; color: var(--muted); font-size: 13px; margin: 14px 0; }
label { display: block; font-size: 13px; color: var(--muted); margin-bottom: 6px; }
input { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border);
  background: transparent; color: var(--text); font: inherit; margin-bottom: 10px; }
.notice { margin: 0 0 16px; color: var(--text); }
.error { margin: 0 0 16px; color: var(--error); }
"""


def render_sign_in_page(
    *,
    start_url: str,
    product_name: str = "Cairnly",
    hidden_fields: dict[str, str] | None = None,
    error: str | None = None,
    notice: str | None = None,
) -> str:
    """HTML for the sign-in choice: GitHub, Google, an email and password, or a magic link."""

    fields = dict(hidden_fields or {})
    buttons = "\n".join(
        f'<a class="button" href="{escape(start_url)}?{escape(urlencode({**fields, "provider": provider}))}">'
        f"{escape(label)}</a>"
        for provider, label in _PROVIDER_LABELS.items()
    )
    hidden = "\n".join(
        f'<input type="hidden" name="{escape(name)}" value="{escape(value)}">' for name, value in fields.items()
    )
    message = ""
    if error:
        message = f'<p class="error" role="alert">{escape(error)}</p>'
    elif notice:
        message = f'<p class="notice" role="status">{escape(notice)}</p>'
    title = f"Sign in to {product_name}"
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escape(title)}</title>
<style>{_STYLE}</style>
</head>
<body>
<main>
<h1>{escape(title)}</h1>
<p>Choose how to sign in.</p>
{message}
{buttons}
<div class="divider">or</div>
<form method="post" action="{escape(start_url)}">
{hidden}
<label for="email">Email</label>
<input id="email" name="email" type="email" autocomplete="email" required>
<label for="password">Password</label>
<input id="password" name="password" type="password" autocomplete="current-password">
<button class="primary" type="submit" name="intent" value="password">Sign in</button>
<button type="submit" name="intent" value="signup">Create account</button>
<div class="divider">or</div>
<button type="submit" name="intent" value="magic_link">Email me a sign-in link</button>
</form>
</main>
</body>
</html>"""


def render_message_page(
    *,
    title: str,
    message: str,
    action_href: str | None = None,
    action_label: str | None = None,
) -> str:
    """A small page for "check your email" and sign-in errors."""

    action = (
        f'<a class="button" href="{escape(action_href)}">{escape(action_label or "Continue")}</a>'
        if action_href
        else ""
    )
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{escape(title)}</title>
<style>{_STYLE}</style>
</head>
<body>
<main>
<h1>{escape(title)}</h1>
<p>{escape(message)}</p>
{action}
</main>
</body>
</html>"""


__all__ = ["render_message_page", "render_sign_in_page"]
