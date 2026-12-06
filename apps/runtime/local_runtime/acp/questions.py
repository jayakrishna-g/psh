"""An ACP agent's questions, asked in Cairnly's question sheet.

An agent asks with a form elicitation (``elicitation/create``): a flat JSON
Schema whose fields are choices, multi-selects, yes/no or free text. Claude
Agent sends its own AskUserQuestion this way, with an optional
``<field>_custom`` box beside each choice for an answer of the user's own.
Cairnly's sheet asks ``ask_user_question`` questions (a question, options, and a
free-text box) and answers each with one string, a multi-select's picks joined
with ", ". This module translates between the two.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

# Claude Agent's per-question "Other" box (claude-agent-acp ``question_<n>_custom``).
CUSTOM_SUFFIX = "_custom"
_YES = {"yes", "y", "true", "on"}
_NO = {"no", "n", "false", "off"}


@dataclass
class FormField:
    key: str
    kind: Literal["choice", "multi", "boolean", "text", "number", "integer"]
    # What the sheet shows, mapped to the value the schema wants.
    choices: dict[str, Any] = field(default_factory=dict)
    custom_key: str | None = None


def _choices(schema: dict[str, Any]) -> dict[str, Any]:
    entries = schema.get("oneOf") or schema.get("anyOf")
    if isinstance(entries, list):
        return {
            str(entry.get("title") or entry.get("const")): entry.get("const")
            for entry in entries
            if isinstance(entry, dict) and "const" in entry
        }
    if isinstance(schema.get("enum"), list):
        names = schema.get("enumNames")
        labels = (
            names
            if isinstance(names, list) and len(names) == len(schema["enum"])
            else schema["enum"]
        )
        return {str(label): value for label, value in zip(labels, schema["enum"], strict=True)}
    return {}


def form_questions(
    message: str, schema: dict[str, Any]
) -> tuple[list[dict[str, Any]], list[FormField]]:
    """The sheet's questions for a form, and how each answer fills the form."""
    raw = schema.get("properties")
    properties: dict[str, Any] = raw if isinstance(raw, dict) else {}
    keys = list(properties)
    customs = {
        key[: -len(CUSTOM_SUFFIX)]
        for key in keys
        if key.endswith(CUSTOM_SUFFIX) and key[: -len(CUSTOM_SUFFIX)] in properties
    }
    asked = [
        key
        for key in keys
        if not (key.endswith(CUSTOM_SUFFIX) and key[: -len(CUSTOM_SUFFIX)] in customs)
    ]
    questions: list[dict[str, Any]] = []
    fields: list[FormField] = []
    for key in asked:
        prop = properties[key] if isinstance(properties[key], dict) else {}
        kind: Any = prop.get("type")
        if kind == "array":
            items = prop.get("items")
            choices = _choices(items if isinstance(items, dict) else {})
            form_field = FormField(key, "multi", choices)
        elif kind == "boolean":
            form_field = FormField(key, "boolean", {"Yes": True, "No": False})
        elif choices := _choices(prop):
            form_field = FormField(key, "choice", choices)
        elif kind in {"number", "integer"}:
            form_field = FormField(key, kind)
        else:
            form_field = FormField(key, "text")
        if key in customs:
            form_field.custom_key = key + CUSTOM_SUFFIX
        # One field carries its question in the message; several carry their own.
        text = prop.get("description") or prop.get("title") or key
        if len(asked) == 1:
            text = message or text
        elif prop.get("title") and prop.get("description"):
            text = f"{prop['title']}: {prop['description']}"
        question: dict[str, Any] = {"question": str(text)}
        if form_field.choices:
            question["options"] = list(form_field.choices)
        if form_field.kind == "multi":
            question["multiple"] = True
        if (default := prop.get("default")) is not None:
            label = next(
                (name for name, value in form_field.choices.items() if value == default), None
            )
            if label is not None:
                question["recommended"] = label
        questions.append(question)
        fields.append(form_field)
    return questions, fields


def form_content(fields: list[FormField], answers: list[str]) -> dict[str, Any]:
    """The form's values from the sheet's answers, one string per question."""
    content: dict[str, Any] = {}
    for form_field, answer in zip(fields, answers, strict=False):
        text = answer.strip()
        if not text:
            continue
        if form_field.kind == "choice":
            if text in form_field.choices:
                content[form_field.key] = form_field.choices[text]
            elif form_field.custom_key:
                content[form_field.custom_key] = text
            else:
                content[form_field.key] = text
        elif form_field.kind == "multi":
            picks = [part.strip() for part in text.split(", ") if part.strip()]
            chosen = [form_field.choices[pick] for pick in picks if pick in form_field.choices]
            others = [pick for pick in picks if pick not in form_field.choices]
            if chosen or not form_field.choices:
                content[form_field.key] = chosen if form_field.choices else picks
            if others and form_field.custom_key:
                content[form_field.custom_key] = ", ".join(others)
        elif form_field.kind == "boolean":
            lowered = text.lower()
            if lowered in _YES or lowered in _NO:
                content[form_field.key] = lowered in _YES
        elif form_field.kind in {"number", "integer"}:
            try:
                number = float(text)
            except ValueError:
                continue
            content[form_field.key] = int(number) if form_field.kind == "integer" else number
        else:
            content[form_field.key] = text
    return content
