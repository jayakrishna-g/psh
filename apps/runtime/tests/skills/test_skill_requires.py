"""A bundled skill's `metadata.requires.skills` arrive with it when it is loaded.

The artifact-* skills build on artifact-base. Its shared rules must reach the
model whether or not the model follows "load artifact-base first", so
`load_skill` returns the base ahead of the skill, once per conversation. A
skill that is not ours keeps `requires` as advice only.
"""

from __future__ import annotations

import re
from pathlib import Path

from local_runtime.skills.toolset import _required_skills, build_skills_toolset
from pydantic_ai import Agent
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart
from pydantic_ai.models.function import FunctionModel

_BUNDLED_SKILLS = Path(__file__).resolve().parents[4] / "packages" / "runtime-bundle" / "skills"


async def _load_in_turn(toolset, *skill_names: str) -> list[str]:
    """One conversation that loads each skill in turn; what each `load_skill` returned."""
    returned: list[str] = []

    def model(messages, info) -> ModelResponse:
        returns = [
            str(part.content)
            for message in messages
            for part in message.parts
            if isinstance(part, ToolReturnPart)
        ]
        if len(returns) < len(skill_names):
            call = ToolCallPart("load_skill", {"skill_name": skill_names[len(returns)]})
            return ModelResponse(parts=[call])
        returned.extend(returns)
        return ModelResponse(parts=[TextPart("done")])

    await Agent(FunctionModel(model), toolsets=[toolset]).run("Make me a report and then a deck")
    return returned


def _skill_names(loaded: str) -> list[str]:
    return re.findall(r"<skill>\s*<name>([^<\n]+)</name>", loaded)


async def test_an_artifact_skill_arrives_with_artifact_base_ahead_of_it() -> None:
    toolset = build_skills_toolset([_BUNDLED_SKILLS])

    reports, slides = await _load_in_turn(toolset, "artifact-reports", "artifact-slides")

    assert _skill_names(reports) == ["artifact-base", "artifact-reports"]
    # The base's references are listed with it, so the model can read them by name.
    assert "references/chinese-text.md" in reports and "references/charts.md" in reports
    # Already in the conversation: the next artifact skill comes alone.
    assert _skill_names(slides) == ["artifact-slides"]


async def test_loading_artifact_base_itself_adds_nothing() -> None:
    toolset = build_skills_toolset([_BUNDLED_SKILLS])

    (base,) = await _load_in_turn(toolset, "artifact-base")

    assert _skill_names(base) == ["artifact-base"]


async def test_a_hidden_base_is_not_delivered() -> None:
    toolset = build_skills_toolset([_BUNDLED_SKILLS], hidden_skills=lambda ctx: {"artifact-base"})

    (reports,) = await _load_in_turn(toolset, "artifact-reports")

    assert _skill_names(reports) == ["artifact-reports"]


async def test_requires_on_a_skill_that_is_not_bundled_stays_advice(tmp_path: Path) -> None:
    for name, front in (
        ("team-shared", ""),
        ("team-doc", 'metadata:\n  requires:\n    skills: ["team-shared"]\n'),
    ):
        folder = tmp_path / name
        folder.mkdir()
        (folder / "SKILL.md").write_text(
            f"---\nname: {name}\ndescription: A test skill named {name}.\n{front}---\n\n# {name}\n",
            encoding="utf-8",
        )
    toolset = build_skills_toolset([tmp_path])
    # Read, so it is the rule below that holds the base back, not a parse miss.
    assert _required_skills(toolset.skills["team-doc"]) == ["team-shared"]

    (doc,) = await _load_in_turn(toolset, "team-doc")

    assert _skill_names(doc) == ["team-doc"]
