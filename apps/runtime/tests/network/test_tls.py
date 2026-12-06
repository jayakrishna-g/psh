"""TLS trust on corporate networks.

The 2026-09-07 bundles showed two TLS realities on one machine at one moment:
Windows SChannel validated a public chain for the gateway while the runtime's
OpenSSL reported CERTIFICATE_VERIFY_FAILED, "unable to get local issuer
certificate", for marketplace and other hosted endpoints. SChannel trusts the enterprise root and
fetches missing intermediates; certifi holds public roots and does neither.

The platform-dependent parts take their inputs by argument so the selection and
assembly logic is exercised on any host, not only on Windows.
"""

from __future__ import annotations

import os
import ssl

import local_runtime.network.tls as tls
import pytest
from local_runtime.network.tls import (
    SERVER_AUTH_OID,
    build_ssl_context,
    is_server_auth_certificate,
    reset_ssl_context,
    resolve_ca_bundle,
    resolve_extra_ca_files,
    ssl_context,
    windows_server_auth_certificates,
)


def _self_signed_ca_pem() -> str:
    """A real self-signed CA, generated fresh for this run.

    Generated rather than embedded: `load_verify_locations` validates what it is
    given, so a hand-written constant would only ever test the error path, and a
    checked-in certificate would eventually expire and fail on a date nobody
    chose.
    """

    from datetime import UTC, datetime, timedelta

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Cairnly Test Root")])
    now = datetime.now(UTC)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(days=1))
        .not_valid_after(now + timedelta(days=3650))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    return certificate.public_bytes(serialization.Encoding.PEM).decode("ascii")


_TEST_CA_PEM = _self_signed_ca_pem()


@pytest.fixture(autouse=True)
def _clear_context_cache() -> None:
    reset_ssl_context()
    yield
    reset_ssl_context()


# ── Environment variables ───────────────────────────────────────────────────


def test_ssl_cert_file_replaces_the_bundle(tmp_path) -> None:
    # The OpenSSL-standard variable. An operator who sets it has said what to
    # trust, and that answer wins outright.
    bundle = tmp_path / "corp.pem"
    bundle.write_text(_TEST_CA_PEM, encoding="utf-8")

    assert resolve_ca_bundle({"SSL_CERT_FILE": str(bundle)}) == ("SSL_CERT_FILE", str(bundle))


def test_requests_ca_bundle_is_honored_too(tmp_path) -> None:
    # The convention most corporate Python tooling documents.
    bundle = tmp_path / "corp.pem"
    bundle.write_text(_TEST_CA_PEM, encoding="utf-8")

    assert resolve_ca_bundle({"REQUESTS_CA_BUNDLE": str(bundle)}) == ("REQUESTS_CA_BUNDLE", str(bundle))


def test_ssl_cert_file_wins_over_requests_ca_bundle(tmp_path) -> None:
    first = tmp_path / "a.pem"
    second = tmp_path / "b.pem"
    first.write_text(_TEST_CA_PEM, encoding="utf-8")
    second.write_text(_TEST_CA_PEM, encoding="utf-8")

    resolved = resolve_ca_bundle(
        {"SSL_CERT_FILE": str(first), "REQUESTS_CA_BUNDLE": str(second)}
    )
    assert resolved == ("SSL_CERT_FILE", str(first))


def test_a_variable_pointing_at_nothing_is_ignored(tmp_path) -> None:
    # load_verify_locations would raise, and failing every outbound request
    # because of a stale environment variable is worse than the default bundle.
    assert resolve_ca_bundle({"SSL_CERT_FILE": str(tmp_path / "missing.pem")}) is None


def test_a_stale_variable_falls_through_to_the_next(tmp_path) -> None:
    good = tmp_path / "good.pem"
    good.write_text(_TEST_CA_PEM, encoding="utf-8")

    resolved = resolve_ca_bundle(
        {
            "SSL_CERT_FILE": str(tmp_path / "missing.pem"),
            "REQUESTS_CA_BUNDLE": str(good),
        }
    )
    assert resolved == ("REQUESTS_CA_BUNDLE", str(good))


def test_blank_and_absent_are_the_same(tmp_path) -> None:
    assert resolve_ca_bundle({}) is None
    assert resolve_ca_bundle({"SSL_CERT_FILE": "   "}) is None


def test_extra_ca_certs_accepts_several_paths(tmp_path) -> None:
    # One variable carrying a root and an intermediate, so nobody has to
    # concatenate files to add both.
    first = tmp_path / "root.pem"
    second = tmp_path / "intermediate.pem"
    first.write_text(_TEST_CA_PEM, encoding="utf-8")
    second.write_text(_TEST_CA_PEM, encoding="utf-8")

    resolved = resolve_extra_ca_files(
        {"SSL_EXTRA_CA_CERTS": f"{first}{os.pathsep}{second}"}
    )
    assert resolved == (str(first), str(second))


def test_extra_ca_certs_skips_missing_paths(tmp_path) -> None:
    good = tmp_path / "root.pem"
    good.write_text(_TEST_CA_PEM, encoding="utf-8")

    resolved = resolve_extra_ca_files(
        {"SSL_EXTRA_CA_CERTS": f"{tmp_path / 'gone.pem'}{os.pathsep}{good}"}
    )
    assert resolved == (str(good),)


def test_no_extra_ca_certs_is_empty() -> None:
    assert resolve_extra_ca_files({}) == ()
    assert resolve_extra_ca_files({"SSL_EXTRA_CA_CERTS": ""}) == ()


# ── Windows certificate store selection ─────────────────────────────────────


def test_a_certificate_trusted_for_everything_qualifies() -> None:
    assert is_server_auth_certificate(True)


def test_a_certificate_trusted_for_server_auth_qualifies() -> None:
    assert is_server_auth_certificate({SERVER_AUTH_OID})
    assert is_server_auth_certificate((SERVER_AUTH_OID, "1.3.6.1.5.5.7.3.2"))


def test_a_certificate_trusted_for_something_else_does_not() -> None:
    # A root trusted only for code signing must not become a TLS trust anchor.
    assert not is_server_auth_certificate({"1.3.6.1.5.5.7.3.3"})
    assert not is_server_auth_certificate(False)
    assert not is_server_auth_certificate(None)


def test_only_der_server_auth_certificates_are_collected() -> None:
    # `cadata` takes DER. The PKCS#7 entries Windows also returns are
    # containers that cannot be handed to OpenSSL this way.
    def enumerate_certificates(store: str):
        if store != "ROOT":
            return []
        return [
            (b"corp-root", "x509_asn", True),
            (b"code-signing-only", "x509_asn", {"1.3.6.1.5.5.7.3.3"}),
            (b"a-bundle", "pkcs_7_asn", True),
            (b"server-auth", "x509_asn", {SERVER_AUTH_OID}),
        ]

    collected = windows_server_auth_certificates(
        enumerate_certificates, stores=("ROOT",)
    )
    assert collected == (b"corp-root", b"server-auth")


def test_the_same_certificate_in_two_stores_is_collected_once() -> None:
    def enumerate_certificates(store: str):
        return [(b"shared-root", "x509_asn", True)]

    collected = windows_server_auth_certificates(
        enumerate_certificates, stores=("ROOT", "CA")
    )
    assert collected == (b"shared-root",)


def test_intermediates_are_collected_as_well() -> None:
    # The other half of what SChannel's AIA fetching provides and OpenSSL
    # lacks: an incomplete chain that Windows can complete locally.
    def enumerate_certificates(store: str):
        return {
            "ROOT": [(b"root", "x509_asn", True)],
            "CA": [(b"intermediate", "x509_asn", True)],
        }[store]

    collected = windows_server_auth_certificates(
        enumerate_certificates, stores=("ROOT", "CA")
    )
    assert collected == (b"root", b"intermediate")


def test_an_unreadable_store_does_not_lose_the_others() -> None:
    def enumerate_certificates(store: str):
        if store == "ROOT":
            raise OSError("access denied")
        return [(b"intermediate", "x509_asn", True)]

    collected = windows_server_auth_certificates(
        enumerate_certificates, stores=("ROOT", "CA")
    )
    assert collected == (b"intermediate",)


# ── Context assembly ────────────────────────────────────────────────────────


def test_a_configured_bundle_is_used(tmp_path) -> None:
    bundle = tmp_path / "corp.pem"
    bundle.write_text(_TEST_CA_PEM, encoding="utf-8")

    context = build_ssl_context(
        environ={"SSL_CERT_FILE": str(bundle)},
        platform="linux",
    )
    assert context.verify_mode == ssl.CERT_REQUIRED
    assert context.check_hostname is True


def test_a_configured_bundle_is_the_whole_trust_store(tmp_path) -> None:
    # "Replaces" has to mean replaces. `ssl.create_default_context()` preloads
    # the OS default store before anything is layered on, which turned a
    # one-root corporate bundle into "that root plus every public CA" while
    # every test that only counted enumerator calls stayed green. The context
    # starts empty, so the bundle is the entire answer.
    bundle = tmp_path / "corp.pem"
    bundle.write_text(_TEST_CA_PEM, encoding="utf-8")

    context = build_ssl_context(
        environ={"SSL_CERT_FILE": str(bundle)},
        platform="linux",
    )

    assert context.cert_store_stats()["x509_ca"] == 1
    assert context.verify_mode is ssl.CERT_REQUIRED
    assert context.check_hostname is True


def test_a_configured_bundle_suppresses_the_windows_store(tmp_path) -> None:
    # An operator who pinned the trust store has said what to trust; quietly
    # layering the machine's roots underneath would widen that decision. Both
    # this module's own store walk AND CPython's (`load_default_certs`, which
    # `create_default_context` runs) must stay out — hence the anchor count,
    # not just the enumerator calls.
    bundle = tmp_path / "corp.pem"
    bundle.write_text(_TEST_CA_PEM, encoding="utf-8")
    enumerated: list[str] = []

    def enumerate_certificates(store: str):
        enumerated.append(store)
        return []

    context = build_ssl_context(
        environ={"SSL_CERT_FILE": str(bundle)},
        platform="win32",
        enumerate_certificates=enumerate_certificates,
    )
    assert enumerated == []
    assert context.cert_store_stats()["x509_ca"] == 1


def test_the_windows_store_is_read_when_no_bundle_is_configured() -> None:
    enumerated: list[str] = []

    def enumerate_certificates(store: str):
        enumerated.append(store)
        return []

    build_ssl_context(
        environ={},
        platform="win32",
        enumerate_certificates=enumerate_certificates,
    )
    assert enumerated == ["ROOT", "CA"]


def test_default_trust_is_certifi_and_nothing_else_off_windows() -> None:
    # Before this module, httpx verified against certifi alone. That is the
    # baseline the Windows store and SSL_EXTRA_CA_CERTS add to — not the OS
    # default paths `create_default_context` would have folded in silently.
    import certifi

    expected = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    expected.load_verify_locations(cafile=certifi.where())

    context = build_ssl_context(environ={}, platform="linux")

    assert context.cert_store_stats() == expected.cert_store_stats()


def test_the_windows_store_layers_on_certifi() -> None:
    baseline = build_ssl_context(environ={}, platform="linux")
    context = build_ssl_context(
        environ={},
        platform="win32",
        enumerate_certificates=_windows_store_with(_TEST_CA_PEM),
    )
    assert context.cert_store_stats()["x509_ca"] == baseline.cert_store_stats()["x509_ca"] + 1


def test_an_unreadable_certifi_bundle_falls_back_to_the_os_store(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # This runs on the connectivity loop's rebuild path. A certifi file that
    # cannot be loaded (truncated install, quarantined file) must degrade to
    # the OS store with verification intact, not raise out of the monitor.
    import certifi

    broken = tmp_path / "cacert.pem"
    broken.write_bytes(b"not a bundle")
    monkeypatch.setattr(certifi, "where", lambda: str(broken))

    # OpenSSL capath stores load roots lazily during a handshake. An empty
    # cert_store_stats() before connecting does not mean Linux trusts nothing.
    # Pin delegation to the OS loader without depending on the host's store.
    loaded = []

    def load_defaults(context, purpose):
        loaded.append(purpose)
        context.load_verify_locations(cadata=_TEST_CA_PEM)

    monkeypatch.setattr(ssl.SSLContext, "load_default_certs", load_defaults)

    warnings: list[str] = []
    monkeypatch.setattr(tls.logger, "warning", lambda event, **_kw: warnings.append(event))

    context = build_ssl_context(environ={}, platform="linux")

    assert "tls_default_bundle_unreadable" in warnings
    assert context.verify_mode is ssl.CERT_REQUIRED
    assert context.check_hostname is True
    assert loaded == [ssl.Purpose.SERVER_AUTH]
    assert context.cert_store_stats()["x509_ca"] == 1


def test_the_windows_store_is_not_read_off_windows() -> None:
    enumerated: list[str] = []

    def enumerate_certificates(store: str):
        enumerated.append(store)
        return []

    build_ssl_context(
        environ={},
        platform="linux",
        enumerate_certificates=enumerate_certificates,
    )
    assert enumerated == []


def test_a_malformed_certificate_does_not_lose_the_good_ones() -> None:
    # Expired and malformed certificates accumulate in a long-lived Windows
    # store. Added as a batch, OpenSSL rejects all of them — which would turn
    # one bad entry into no supplemental trust at all.
    real_der = ssl.PEM_cert_to_DER_cert(_TEST_CA_PEM)

    def enumerate_certificates(store: str):
        if store != "ROOT":
            return []
        return [
            (b"not a certificate at all", "x509_asn", True),
            (real_der, "x509_asn", True),
        ]

    context = build_ssl_context(
        environ={},
        platform="win32",
        enumerate_certificates=enumerate_certificates,
    )
    subjects = {cert["subject"] for cert in context.get_ca_certs()}
    assert any("Test Root" in str(subject) for subject in subjects)


def test_extra_certificates_are_added_on_top_of_the_default_bundle(tmp_path) -> None:
    # "Extra" means extra: the public roots the process was relying on a moment
    # ago must survive.
    extra = tmp_path / "corp-root.pem"
    extra.write_text(_TEST_CA_PEM, encoding="utf-8")

    baseline = build_ssl_context(environ={}, platform="linux")
    context = build_ssl_context(
        environ={"SSL_EXTRA_CA_CERTS": str(extra)},
        platform="linux",
    )
    assert len(context.get_ca_certs()) == len(baseline.get_ca_certs()) + 1


def test_an_unreadable_extra_certificate_does_not_fail_the_context(tmp_path) -> None:
    junk = tmp_path / "junk.pem"
    junk.write_text("this is not a certificate", encoding="utf-8")

    context = build_ssl_context(
        environ={"SSL_EXTRA_CA_CERTS": str(junk)},
        platform="linux",
    )
    assert context.verify_mode == ssl.CERT_REQUIRED


def test_verification_is_never_weakened(tmp_path) -> None:
    # Nothing here may become a way to turn verification off — the fix for a
    # trust problem must not be an opt-out from trust.
    for environ in ({}, {"SSL_EXTRA_CA_CERTS": str(tmp_path / "missing.pem")}):
        context = build_ssl_context(environ=environ, platform="linux")
        assert context.verify_mode == ssl.CERT_REQUIRED
        assert context.check_hostname is True


# ── Caching ─────────────────────────────────────────────────────────────────


def test_the_context_is_built_once(monkeypatch: pytest.MonkeyPatch) -> None:
    # Assembling it walks the entire Windows store, and every client wants the
    # same answer — including the ones rebuilt on a path that is already unhappy.
    builds = 0
    real_build = tls.build_ssl_context

    def counting_build(**kwargs: object):
        nonlocal builds
        builds += 1
        return real_build(**kwargs)

    monkeypatch.setattr(tls, "build_ssl_context", counting_build)

    first = ssl_context()
    second = ssl_context()
    assert first is second
    assert builds == 1


def test_resetting_rebuilds_the_context() -> None:
    first = ssl_context()
    reset_ssl_context()
    assert ssl_context() is not first


# ── An unreadable configured bundle falls back ──────────────────────────────
#
# `resolve_ca_bundle` only checks that the path exists. A file that exists but
# whose contents OpenSSL rejects — truncated, empty, rewritten mid-write by a
# management tool — must fall back to exactly the trust the process would have
# had without the variable, and must say which file it abandoned.


def _windows_store_with(certificate_pem: str):
    """An enumerator yielding one server-auth DER certificate."""

    from cryptography import x509
    from cryptography.hazmat.primitives import serialization

    certificate = x509.load_pem_x509_certificate(certificate_pem.encode())
    der = certificate.public_bytes(serialization.Encoding.DER)

    def enumerate_store(store: str):
        assert store in ("ROOT", "CA")
        return [(der, "x509_asn", True)]

    return enumerate_store


@pytest.mark.parametrize(
    "contents",
    [
        pytest.param(b"", id="empty"),
        pytest.param(b"not a certificate at all", id="garbage"),
        pytest.param(_TEST_CA_PEM.encode()[:64], id="truncated-pem"),
    ],
)
def test_an_unreadable_bundle_falls_back_without_raising(
    tmp_path, contents: bytes
) -> None:
    broken = tmp_path / "broken.pem"
    broken.write_bytes(contents)

    context = build_ssl_context(
        environ={"SSL_CERT_FILE": str(broken)},
        platform="linux",
    )

    # Verification is never weakened by a broken configuration.
    assert context.verify_mode is ssl.CERT_REQUIRED
    assert context.check_hostname is True


def test_an_unreadable_bundle_logs_the_file_and_variable(tmp_path, monkeypatch) -> None:
    broken = tmp_path / "broken.pem"
    broken.write_bytes(b"not a pem")

    warnings: list[dict] = []

    def capture_warning(event: str, **kwargs):
        warnings.append({"event": event, **kwargs})

    monkeypatch.setattr(tls.logger, "warning", capture_warning)

    build_ssl_context(
        environ={"REQUESTS_CA_BUNDLE": str(broken)},
        platform="linux",
    )

    record = next(w for w in warnings if w["event"] == "tls_ca_bundle_unreadable")
    assert record["variable"] == "REQUESTS_CA_BUNDLE"
    assert record["path"] == str(broken)
    assert "falling_back_to_default_bundle" in record["action"]


def test_a_good_bundle_still_wins_outright(tmp_path) -> None:
    # The fallback must not change the success path: a readable configured
    # bundle suppresses the Windows store rather than layering under it.
    good = tmp_path / "corp.pem"
    good.write_text(_TEST_CA_PEM, encoding="utf-8")

    calls: list[str] = []

    def enumerate_store(store: str):
        calls.append(store)
        return []

    context = build_ssl_context(
        environ={"SSL_CERT_FILE": str(good)},
        platform="win32",
        enumerate_certificates=enumerate_store,
    )

    assert calls == []  # a working configured bundle means no store walk
    assert context.cert_store_stats()["x509_ca"] == 1  # ...and no OS defaults
    assert context.verify_mode is ssl.CERT_REQUIRED


def test_fallback_restores_the_windows_store(tmp_path) -> None:
    # A Windows host that loses its configured bundle to a bad file must get
    # the machine store back — that store is where the enterprise root lives.
    broken = tmp_path / "broken.pem"
    broken.write_bytes(b"garbage bytes")

    store_calls: list[str] = []
    enumerator = _windows_store_with(_TEST_CA_PEM)
    real_enumerate = enumerator

    def enumerate_store(store: str):
        store_calls.append(store)
        return real_enumerate(store)

    context = build_ssl_context(
        environ={"SSL_CERT_FILE": str(broken)},
        platform="win32",
        enumerate_certificates=enumerate_store,
    )

    assert store_calls == ["ROOT", "CA"]  # the store was consulted
    assert context.verify_mode is ssl.CERT_REQUIRED
    assert context.check_hostname is True


def test_fallback_honors_extra_ca_paths(tmp_path) -> None:
    # "Extra" means extra even when the replacement bundle is broken: the
    # operator's additional anchors must not be lost along with the bad file.
    broken = tmp_path / "broken.pem"
    broken.write_bytes(b"garbage")

    extra = tmp_path / "extra.pem"
    extra.write_text(_TEST_CA_PEM, encoding="utf-8")

    context = build_ssl_context(
        environ={
            "REQUESTS_CA_BUNDLE": str(broken),
            "SSL_EXTRA_CA_CERTS": str(extra),
        },
        platform="linux",
    )

    # The extra anchor must actually be in the context's store. Build the
    # same context WITHOUT the extra path and compare anchor counts: the
    # difference is exactly the one anchor the extra PEM contributed.
    without_extra = build_ssl_context(
        environ={"REQUESTS_CA_BUNDLE": str(broken)},
        platform="linux",
    )
    with_extra_stats = context.cert_store_stats()
    without_extra_stats = without_extra.cert_store_stats()
    assert with_extra_stats["x509_ca"] == without_extra_stats["x509_ca"] + 1
