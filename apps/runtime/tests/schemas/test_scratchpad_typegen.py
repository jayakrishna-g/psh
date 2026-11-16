from pathlib import Path

from local_runtime.schemas.typegen import (
    default_scratchpad_contract_output_path,
    render_scratchpad_contract_typescript,
)


def test_generated_scratchpad_browser_contract_is_current() -> None:
    generated = default_scratchpad_contract_output_path()

    assert (
        generated
        == Path(__file__).parents[4] / "packages/runtime-bindings/src/scratchpad/generated-contract.ts"
    )
    assert generated.read_text(encoding="utf-8") == render_scratchpad_contract_typescript()
