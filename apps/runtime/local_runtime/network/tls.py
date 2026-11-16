"""TLS trust that survives corporate networks.

The runtime's httpx2 clients verify against the bundle Python ships with —
certifi — which contains public roots and nothing else. That is the right
default and the wrong one behind TLS inspection: an enterprise proxy re-signs
every connection with a private CA, and a store of public roots cannot build a
chain to it.

The 2026-09-07 incident showed this directly, and showed it as a *split*. On the
same host, in the same minutes, Windows SChannel validated a public chain for
the gateway — that is what the diagnostic script and the Electron updater use —
while the runtime's OpenSSL reported CERTIFICATE_VERIFY_FAILED, "unable to get
local issuer certificate", for the marketplace and other hosted endpoints. Two TLS
realities on one machine. SChannel wins because it trusts the enterprise root
that IT installed, and because it fetches missing intermediates over AIA, which
OpenSSL does not do at all.

So this module gives the runtime the same two advantages, in the two ways that
are available to it:

* honor the standard environment variables an administrator or a corporate
  image already sets — `SSL_CERT_FILE` and `REQUESTS_CA_BUNDLE` to replace the
  bundle, `SSL_EXTRA_CA_CERTS` to add to it;
* on Windows, load the machine's own certificate store as a *supplemental*
  trust source, so a root that IT deployed through Group Policy is trusted here
  without anyone having to export a `.pem` and set a variable.

Supplemental, not replacement, is the important word. The Windows store is added
on top of certifi rather than instead of it, so a machine with an incomplete
local store does not lose the public roots it was relying on a moment ago.

The context is built once and cached: assembling it walks the whole Windows
store, and every client in the process wants the same answer.
"""

from __future__ import annotations

import os
import ssl
import sys
from collections.abc import Iterable, Mapping, Sequence
from typing import Any

import structlog

logger = structlog.get_logger(__name__)

#: Variables that *replace* the trust bundle, in the order they are consulted.
#: `SSL_CERT_FILE` is OpenSSL's own and wins; `REQUESTS_CA_BUNDLE` is the
#: convention most corporate Python tooling documents, so it is honored too.
CA_BUNDLE_ENV_VARS = ("SSL_CERT_FILE", "REQUESTS_CA_BUNDLE")

#: Variable that *adds* to the trust bundle. Accepts several paths separated by
#: the platform path separator, so one variable can carry a root and an
#: intermediate without anyone having to concatenate files.
EXTRA_CA_ENV_VAR = "SSL_EXTRA_CA_CERTS"

#: The extended-key-usage OID for TLS server authentication. Windows marks each
#: stored certificate with the purposes it is trusted for, and a root trusted
#: only for, say, code signing must not become a TLS trust anchor here.
SERVER_AUTH_OID = "1.3.6.1.5.5.7.3.1"

#: Windows logical stores worth reading. ROOT holds the trust anchors — this is
#: where an enterprise or an inspection proxy's CA lands. CA holds
#: intermediates, which is the other half of what SChannel's AIA fetching gives
#: it and OpenSSL otherwise lacks.
WINDOWS_CERT_STORES = ("ROOT", "CA")


def resolve_ca_bundle(environ: Mapping[str, str]) -> tuple[str, str] | None:
    """The replacement bundle an operator configured, if any, with its variable.

    Returns ``(variable_name, path)`` — the variable is needed by the caller to
    log which configuration the fallback had to abandon. A variable pointing at
    a path that does not exist is ignored rather than honored:
    `load_verify_locations` would raise, and failing every outbound request
    because of a stale environment variable is worse than falling back to the
    default bundle. It is logged, because a silently ignored setting is its own
    kind of support call.
    """

    for name in CA_BUNDLE_ENV_VARS:
        value = (environ.get(name) or "").strip()
        if not value:
            continue
        if not os.path.isfile(value):
            logger.warning("tls_ca_bundle_missing", variable=name, path=value)
            continue
        return name, value
    return None


def resolve_extra_ca_files(environ: Mapping[str, str]) -> tuple[str, ...]:
    """Additional trust anchors to layer on top of the bundle."""

    raw = (environ.get(EXTRA_CA_ENV_VAR) or "").strip()
    if not raw:
        return ()

    resolved: list[str] = []
    for candidate in raw.split(os.pathsep):
        path = candidate.strip()
        if not path:
            continue
        if not os.path.isfile(path):
            logger.warning("tls_extra_ca_missing", variable=EXTRA_CA_ENV_VAR, path=path)
            continue
        resolved.append(path)
    return tuple(resolved)


def is_server_auth_certificate(trust: Any) -> bool:
    """Whether Windows trusts this certificate for TLS server authentication.

    `ssl.enum_certificates` reports `True` for "all purposes", or a set of
    extended-key-usage OIDs. Anything else — including a certificate explicitly
    trusted for nothing — is not a TLS trust anchor.
    """

    if trust is True:
        return True
    if isinstance(trust, (set, frozenset, tuple, list)):
        return SERVER_AUTH_OID in trust
    return False


def windows_server_auth_certificates(
    enumerate_certificates: Any,
    stores: Sequence[str] = WINDOWS_CERT_STORES,
) -> tuple[bytes, ...]:
    """DER certificates from the Windows stores, usable as TLS trust anchors.

    Takes the enumerator as an argument so the selection logic can be tested on
    any platform. Duplicates are dropped — a certificate commonly appears in
    more than one store, and adding it twice is wasted work in the context.
    """

    seen: set[bytes] = set()
    collected: list[bytes] = []
    for store in stores:
        try:
            entries: Iterable[tuple[bytes, str, Any]] = enumerate_certificates(store)
        except Exception:
            # A store that cannot be read is not fatal: the others, and certifi
            # underneath them, still apply.
            logger.warning("tls_windows_store_unreadable", store=store, exc_info=True)
            continue
        for cert_bytes, encoding, trust in entries:
            # `cadata` accepts DER bytes. `x509_asn` is DER; the PKCS#7 entries
            # Windows also returns are containers this cannot hand to OpenSSL.
            if encoding != "x509_asn":
                continue
            if not is_server_auth_certificate(trust):
                continue
            if cert_bytes in seen:
                continue
            seen.add(cert_bytes)
            collected.append(cert_bytes)
    return tuple(collected)


def _empty_client_context() -> ssl.SSLContext:
    """A verifying client context that trusts nothing yet.

    Deliberately not ``ssl.create_default_context()``: that helper also calls
    ``load_default_certs`` — OpenSSL's default paths, and on Windows the ROOT
    and CA stores — before returning, so anything layered on it *adds to* the
    machine's trust rather than defining it. A configured bundle has to be the
    whole answer, and the Windows store has to be a choice this module makes
    (and can decline when a bundle is configured), so the context starts empty
    and every anchor below is one this module put there. The hardening
    ``create_default_context`` applies is applied here by hand.
    """

    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.options |= ssl.OP_NO_COMPRESSION
    if ssl.HAS_ALPN:
        # What httpx offers on the context it would otherwise build itself.
        context.set_alpn_protocols(["http/1.1"])
    return context


def _load_default_bundle(context: ssl.SSLContext) -> None:
    """Load the public roots that were the only trust source before this.

    certifi is the bundle httpx verifies against by default, so it is the
    baseline here. If it cannot be loaded — a truncated file in a broken
    install, a quarantined file — the OS default store is the fallback: this
    runs on the connectivity loop's rebuild path, and raising here would end
    the monitor rather than fail one round.
    """

    try:
        import certifi

        context.load_verify_locations(cafile=certifi.where())
    except Exception:
        logger.warning(
            "tls_default_bundle_unreadable",
            action="falling_back_to_os_default_store",
            exc_info=True,
        )
        context.load_default_certs(ssl.Purpose.SERVER_AUTH)


def build_ssl_context(
    *,
    environ: Mapping[str, str] | None = None,
    platform: str | None = None,
    enumerate_certificates: Any = None,
) -> ssl.SSLContext:
    """Assemble the trust store this process should verify against.

    Order matters and is the whole design:

    1. A configured replacement bundle wins outright — an operator who set
       `SSL_CERT_FILE` has said what to trust, and layering extra roots under
       that would quietly widen it.
    2. Otherwise certifi, exactly as before, plus the Windows store on top.
    3. `SSL_EXTRA_CA_CERTS` is applied in both cases, because "extra" means
       extra.

    A configured bundle that cannot be *loaded* (truncated PEM, empty file, a
    file a management tool rewrote mid-write) falls back to the same trust as if
    the variable had never been set: certifi, plus the Windows store on a
    Windows host, plus `SSL_EXTRA_CA_CERTS`. An unreadable bundle must cost the
    process the enterprise roots it was meant to add, never the public roots it
    was already relying on — and never verification itself.

    Every argument is injectable so the assembly can be tested away from the
    machine's real environment and real certificate store.
    """

    environ = os.environ if environ is None else environ
    platform = sys.platform if platform is None else platform

    context = _empty_client_context()

    configured = resolve_ca_bundle(environ)
    sources: list[str] = []
    bundle_loaded = False
    if configured is not None:
        variable, path = configured
        try:
            context.load_verify_locations(cafile=path)
            sources.append(f"env:{path}")
            bundle_loaded = True
        except Exception:
            # The bundle existed but OpenSSL rejected its contents. Act as if
            # the variable had never been set: the default bundle, the Windows
            # store, and the extra CA paths all get their normal treatment, so
            # the process keeps the public roots — and verification — it had
            # before this module existed. Name the file and the variable so a
            # support bundle shows exactly which setting to fix.
            logger.warning(
                "tls_ca_bundle_unreadable",
                variable=variable,
                path=path,
                action="falling_back_to_default_bundle",
                exc_info=True,
            )
    if not bundle_loaded:
        _load_default_bundle(context)
        sources.append("certifi")

        if platform == "win32":
            enumerator = enumerate_certificates
            if enumerator is None:
                enumerator = getattr(ssl, "enum_certificates", None)
            if enumerator is not None:
                added = _add_certificates(
                    context,
                    windows_server_auth_certificates(enumerator),
                )
                if added:
                    sources.append(f"windows-store:{added}")

    for path in resolve_extra_ca_files(environ):
        try:
            context.load_verify_locations(cafile=path)
            sources.append(f"extra:{path}")
        except Exception:
            logger.warning("tls_extra_ca_unreadable", path=path, exc_info=True)

    logger.info("tls_trust_configured", sources=sources)
    return context


def _add_certificates(context: ssl.SSLContext, certificates: Sequence[bytes]) -> int:
    """Add DER certificates one at a time; returns how many were accepted.

    One at a time on purpose. Expired or malformed certificates do accumulate in
    a long-lived Windows store, and OpenSSL rejects the whole batch if they are
    added together — which would turn a store with one bad entry into no
    supplemental trust at all.
    """

    added = 0
    for cert in certificates:
        try:
            context.load_verify_locations(cadata=cert)
            added += 1
        except Exception:
            continue
    return added


_cached_context: ssl.SSLContext | None = None


def ssl_context() -> ssl.SSLContext:
    """The process-wide verification context, built once.

    Cached because assembling it walks the entire Windows certificate store, and
    it is wanted on the construction of every client — including the ones the
    connectivity loop rebuilds when egress goes bad, which would otherwise pay
    that cost on a path that is already unhappy.
    """

    global _cached_context
    if _cached_context is None:
        _cached_context = build_ssl_context()
    return _cached_context


def reset_ssl_context() -> None:
    """Drop the cached context so the next caller rebuilds it."""

    global _cached_context
    _cached_context = None
