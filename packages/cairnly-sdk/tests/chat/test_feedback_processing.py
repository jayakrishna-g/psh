from cairnly_sdk.chat.feedback_processing import (
    detect_feedback_language,
    normalize_feedback_comment,
    pii_redaction_status,
    sanitize_feedback_comment,
    translation_status_for_language,
)


def test_normalize_feedback_comment_trims_and_limits() -> None:
    assert normalize_feedback_comment("  hello  ") == "hello"
    assert normalize_feedback_comment("x" * 3000) == "x" * 2000
    assert normalize_feedback_comment("   ") is None


def test_detect_feedback_language_handles_english_and_chinese() -> None:
    assert detect_feedback_language("This was wrong") == "en"
    assert detect_feedback_language("这个回答不清楚") == "zh"
    assert detect_feedback_language("12345") == "unknown"
    assert detect_feedback_language(None) is None


def test_pii_redaction_status_flags_obvious_entities() -> None:
    assert pii_redaction_status(None) == "skipped_metadata_only"
    assert pii_redaction_status("No private data here") == "no_pii_detected"
    assert pii_redaction_status("Email harshp@example.com") == "redacted"
    assert pii_redaction_status("Call +1 555 123 4567") == "redacted"
    assert pii_redaction_status("See https://example.com/meeting") == "redacted"


def test_sanitize_feedback_comment_replaces_entities_with_placeholders() -> None:
    result = sanitize_feedback_comment("Email harshp@example.com and call +1 555 123 4567")
    assert result.status == "redacted"
    assert "[EMAIL_1]" in result.sanitized_text
    assert "[PHONE_1]" in result.sanitized_text
    assert "harshp@example.com" not in result.sanitized_text
    assert "+1 555 123 4567" not in result.sanitized_text
    assert result.entities == ["EMAIL", "PHONE"]


def test_sanitize_feedback_comment_returns_original_when_no_pii() -> None:
    result = sanitize_feedback_comment("No private data here")
    assert result.status == "no_pii_detected"
    assert result.sanitized_text == "No private data here"
    assert result.entities == []


def test_sanitize_feedback_comment_skips_empty_input() -> None:
    result = sanitize_feedback_comment(None)
    assert result.status == "skipped_metadata_only"
    assert result.sanitized_text is None


def test_sanitize_feedback_comment_detects_explicit_id_labels() -> None:
    result = sanitize_feedback_comment("My token: abc12345 and password: secret999")
    assert result.status == "redacted"
    assert "[ID_1]" in result.sanitized_text
    assert "[ID_2]" in result.sanitized_text
    assert "abc12345" not in result.sanitized_text


def test_translation_status_for_language() -> None:
    assert translation_status_for_language(None) == "not_requested"
    assert translation_status_for_language("en") == "not_needed"
    assert translation_status_for_language("zh") == "pending"
