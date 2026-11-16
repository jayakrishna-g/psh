#!/usr/bin/env python3
"""Validate a PR description (and optionally title) against the PR template.

Enforcement for the pr-workflow skill's resources/pr-template.md. Exit 0 = pass,
1 = violations (printed one per line), 2 = usage/IO error.

Usage:
    check_pr_description.py <description-file> [--template PATH] [--title TEXT]

Checks:
  1. Every '## ' heading from the template is present, in template order.
  2. No leftover <!-- guidance comments.
  3. Every section has real content after comments are stripped.
  4. Testing section: at least one checkbox ticked ([x]).
  5. No TODO/TBD placeholders.
  6. With --title: conventional-commit format (type(scope): subject),
     matching this repo's history.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

DEFAULT_TEMPLATE = Path(__file__).resolve().parent.parent / "resources" / "pr-template.md"
CONVENTIONAL_TITLE = re.compile(
    r"^(feat|fix|chore|docs|refactor|test|perf|ci|build|revert|style)"
    r"(\([a-zA-Z0-9,._/* -]+\))?!?:\s+\S"
)


def parse_sections(text: str) -> list[tuple[str, str]]:
    """Split markdown into (heading, body) pairs on '## ' boundaries."""
    sections: list[tuple[str, list[str]]] = []
    current: tuple[str, list[str]] | None = None
    for line in text.splitlines():
        m = re.match(r"^##\s+(.+?)\s*$", line)
        if m:
            if current is not None:
                sections.append(current)
            current = (m.group(1), [])
        elif current is not None:
            current[1].append(line)
    if current is not None:
        sections.append(current)
    return [(h, "\n".join(b)) for h, b in sections]


def strip_comments(text: str) -> str:
    return re.sub(r"<!--.*?-->", "", text, flags=re.DOTALL)


def strip_code(text: str) -> str:
    """Remove fenced code blocks and inline code spans.

    Placeholder/comment scans must run on prose only: a description that
    documents this validator (or quotes any marker) legitimately contains
    `<!--` / `TODO` inside backticks, and those are not violations.
    """
    # Both ``` and ~~~ are valid Markdown fences; matching only backticks let a
    # placeholder inside a tilde fence escape the exemption.
    text = re.sub(r"^([`~]{3,}).*?^\1[^\n]*$", "", text, flags=re.DOTALL | re.MULTILINE)
    return re.sub(r"`[^`\n]*`", "", text)


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2

    desc_path = Path(argv[1])
    template_path = DEFAULT_TEMPLATE
    title: str | None = None

    i = 2
    while i < len(argv):
        if argv[i] == "--template" and i + 1 < len(argv):
            template_path = Path(argv[i + 1])
            i += 2
        elif argv[i] == "--title" and i + 1 < len(argv):
            title = argv[i + 1]
            i += 2
        else:
            print(f"unknown argument: {argv[i]}", file=sys.stderr)
            return 2

    try:
        desc_text = desc_path.read_text(encoding="utf-8")
        template_text = template_path.read_text(encoding="utf-8")
    except OSError as exc:
        print(f"cannot read file: {exc}", file=sys.stderr)
        return 2

    violations: list[str] = []

    tmpl_sections = parse_sections(template_text)
    desc_sections = parse_sections(desc_text)
    tmpl_headings = [h for h, _ in tmpl_sections]
    desc_headings = [h for h, _ in desc_sections]

    # 1. All template headings present.
    for heading in tmpl_headings:
        if heading not in desc_headings:
            violations.append(f"missing section: '## {heading}'")

    # 1b. Present headings keep template order (extra headings are allowed,
    #     e.g. an appendix, but reordering the template is a violation).
    present_in_order = [h for h in desc_headings if h in tmpl_headings]
    expected_in_order = [h for h in tmpl_headings if h in desc_headings]
    if present_in_order != expected_in_order:
        violations.append(
            "sections out of template order: "
            f"got {present_in_order}, expected {expected_in_order}"
        )

    # 2. No leftover guidance comments (prose only — quoted markers in code
    #    spans are documentation, not leftovers).
    prose = strip_code(desc_text)
    if "<!--" in prose:
        n = prose.count("<!--")
        violations.append(
            f"{n} leftover template comment(s) ('<!--'): fill the section and delete the guidance"
        )

    # 3. Every template section has real content.
    body_by_heading = dict(desc_sections)
    for heading in tmpl_headings:
        body = body_by_heading.get(heading)
        if body is None:
            continue  # already reported as missing
        content = strip_comments(body).strip()
        # Checkbox-only lines count as content only if one is ticked (check 4).
        if not content:
            violations.append(f"section '## {heading}' is empty")

    # 4. Testing checkboxes: at least one ticked. Require a checkbox to EXIST:
    # previously a Testing section with prose and no checkboxes passed while an
    # empty one failed, which is backwards — the rule is "claim your verification
    # method", and prose alone does not claim it.
    # Run on PROSE: a description that quotes `- [x]` inside backticks documents
    # the format without claiming a verification, and must not satisfy the rule.
    testing = strip_code(strip_comments(body_by_heading.get("Testing", "")))
    if "- [x]" not in testing.lower():
        if "- [" in testing:
            violations.append("section '## Testing': tick at least one checkbox ([x])")
        else:
            violations.append(
                "section '## Testing': no checkboxes found — tick at least one "
                "to state how this was verified"
            )

    # 5. Placeholder words. Code spans/blocks are exempt: a description may
    # legitimately quote a marker inside backticks (this validator's own docs do),
    # and strip_code() exists precisely for this — using strip_comments() here
    # contradicted both the helper's contract and this rule's intent.
    prose = strip_code(strip_comments(desc_text))
    for word in ("TODO", "TBD", "FIXME", "XXX"):
        if re.search(rf"\b{word}\b", prose):
            violations.append(f"placeholder '{word}' left in description")

    # 6. Optional title check.
    if title is not None and not CONVENTIONAL_TITLE.match(title):
        violations.append(
            "title is not conventional-commit style "
            "(expected: type(scope): subject — e.g. 'fix(runtime): scrub env')"
        )

    if violations:
        print(f"PR description FAILED validation ({len(violations)} violation(s)):")
        for v in violations:
            print(f"  - {v}")
        return 1

    sections_checked = len(tmpl_headings)
    print(f"PR description OK: {sections_checked} template sections filled"
          + (", title conventional" if title is not None else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
