import pytest
from local_runtime.prompts.files import expand_prompt, load_prompts


def write(root, name="review.prompt.md", text="Review the changes."):
    path = root / ".cairnly/prompts" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


def test_discovery_and_arguments(tmp_path):
    write(
        tmp_path,
        text="---\nname: review-code\ndescription: Review code\nargument-hint: files to check\n---\nReview [rules](../../rules.md).",
    )
    (prompt,) = load_prompts(tmp_path)
    assert (prompt.name, prompt.description, prompt.argument_hint) == (
        "review-code",
        "Review code",
        "files to check",
    )
    expanded = expand_prompt(tmp_path, "/review-code src/main.py")
    assert "Review [rules](../../rules.md)." in expanded
    assert ".cairnly/prompts/review.prompt.md" in expanded
    assert "Additional user input:\nsrc/main.py" in expanded
    assert "argument-hint:" not in expanded


def test_plain_prompt_and_live_edit_delete(tmp_path):
    p = write(tmp_path)
    assert "Review the changes." in expand_prompt(tmp_path, "/review")
    p.write_text("New task")
    assert "New task" in expand_prompt(tmp_path, "/review")
    p.unlink()
    assert expand_prompt(tmp_path, "/review") == "/review"


@pytest.mark.parametrize(
    "text",
    [
        "---\nname: ../bad\n---\nBody",
        "---\ntools: [execute]\n---\nBody",
        "---\nname: compact\n---\nBody",
        "---\ndescription: []\n---\nBody",
        "---\n[bad]\n---\nBody",
        "---\nname: bad",
        "",
        "x" * (128 * 1024 + 1),
    ],
    ids=["name", "unsupported", "reserved", "type", "mapping", "frontmatter", "empty", "oversize"],
)
def test_invalid_prompt_is_isolated(tmp_path, text):
    write(tmp_path, "bad.prompt.md", text)
    write(tmp_path)
    assert [p.name for p in load_prompts(tmp_path)] == ["review"]


def test_suffix_containment_and_duplicate_names(tmp_path):
    write(tmp_path)
    write(tmp_path, "plain.md", "Ignored")
    write(tmp_path, "duplicate.prompt.md", "---\nname: review\n---\nDuplicate")
    outside = tmp_path / "outside.prompt.md"
    outside.write_text("Outside")
    (tmp_path / ".cairnly/prompts/link.prompt.md").symlink_to(outside)
    assert len(load_prompts(tmp_path)) == 1


@pytest.mark.parametrize(
    "text", ["hello /review", "/unknown arg", "/review-other", "https://example.com/review", ""]
)
def test_only_leading_exact_command_is_expanded(tmp_path, text):
    write(tmp_path)
    assert expand_prompt(tmp_path, text) == text
