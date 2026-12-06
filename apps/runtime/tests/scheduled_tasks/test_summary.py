"""Workspace naming for notifications: never show the user a raw identifier."""

from __future__ import annotations

from local_runtime.scheduled_tasks.summary import workspace_label


def test_a_real_folder_is_named_by_its_leaf():
    assert workspace_label(r"C:\Users\alex\Downloads") == "Downloads"
    assert workspace_label("/home/me/projects/ai_tools") == "ai_tools"


def test_exploration_workspaces_are_named_by_kind_not_uuid():
    # The reported bug: a card read "Workspace 582ec874-97e3-...".
    root = r"C:\Users\alex\.cairnly-workspaces\582ec874-97e3-454b-9129-2ce2650cf2ac"
    assert workspace_label(root) == "Exploration workspace"
    assert workspace_label("/home/me/.cairnly-workspaces/582ec874-97e3-454b-9129-2ce2650cf2ac") == (
        "Exploration workspace"
    )


def test_a_uuid_folder_elsewhere_keeps_its_name():
    # Only the exploration directory gets the special case.
    root = r"C:\projects\582ec874-97e3-454b-9129-2ce2650cf2ac"
    assert workspace_label(root) == "582ec874-97e3-454b-9129-2ce2650cf2ac"


def test_missing_root_has_no_label():
    assert workspace_label(None) is None
    assert workspace_label("") is None
