"""An agent's form (Claude's AskUserQuestion, say) as Cairnly's questions, and back."""

from __future__ import annotations

from local_runtime.acp.questions import form_content, form_questions

# What claude-agent-acp sends for two AskUserQuestion questions.
CLAUDE_FORM = {
    "type": "object",
    "properties": {
        "question_0": {
            "type": "string",
            "title": "Database",
            "description": "Which database?",
            "oneOf": [
                {"const": "Postgres", "title": "Postgres", "description": "Server"},
                {"const": "SQLite", "title": "SQLite"},
            ],
        },
        "question_0_custom": {"type": "string", "title": "Other"},
        "question_1": {
            "type": "array",
            "title": "Extras",
            "description": "Which extras?",
            "items": {
                "anyOf": [
                    {"const": "cache", "title": "Cache"},
                    {"const": "queue", "title": "Queue"},
                ]
            },
        },
        "question_1_custom": {"type": "string", "title": "Other"},
    },
}


def test_claudes_questions_become_cairnly_questions_with_their_other_box_folded_in():
    questions, _ = form_questions("Please answer the following questions.", CLAUDE_FORM)
    assert questions == [
        {"question": "Database: Which database?", "options": ["Postgres", "SQLite"]},
        {"question": "Extras: Which extras?", "options": ["Cache", "Queue"], "multiple": True},
    ]


def test_answers_fill_the_form_with_its_own_values_and_typed_text_goes_to_other():
    _, fields = form_questions("", CLAUDE_FORM)
    # The sheet answers one string per question; a multi-select's picks joined.
    assert form_content(fields, ["SQLite", "Cache, Queue"]) == {
        "question_0": "SQLite",
        "question_1": ["cache", "queue"],
    }
    assert form_content(fields, ["DuckDB", "Cache, a message bus"]) == {
        "question_0_custom": "DuckDB",
        "question_1": ["cache"],
        "question_1_custom": "a message bus",
    }
    # A skipped question is left out, as the form allows.
    assert form_content(fields, ["", ""]) == {}


def test_one_question_is_asked_in_the_forms_message():
    form = {"type": "object", "properties": {"question_0": CLAUDE_FORM["properties"]["question_0"]}}
    questions, _ = form_questions("Which database should I use?", form)
    assert questions[0]["question"] == "Which database should I use?"


def test_other_agents_fields_map_by_type():
    form = {
        "type": "object",
        "properties": {
            "proceed": {"type": "boolean", "title": "Proceed?", "default": True},
            "workers": {"type": "integer", "title": "How many workers?"},
            "region": {"type": "string", "title": "Region", "enum": ["eu", "us"]},
            "note": {"type": "string", "title": "Anything else?"},
        },
    }
    questions, fields = form_questions("Setup", form)
    assert questions == [
        {"question": "Proceed?", "options": ["Yes", "No"], "recommended": "Yes"},
        {"question": "How many workers?"},
        {"question": "Region", "options": ["eu", "us"]},
        {"question": "Anything else?"},
    ]
    assert form_content(fields, ["No", "4", "us", "ship it"]) == {
        "proceed": False,
        "workers": 4,
        "region": "us",
        "note": "ship it",
    }
    # An answer the field cannot hold is left out rather than sent malformed.
    assert form_content(fields, ["maybe", "four", "", ""]) == {}
