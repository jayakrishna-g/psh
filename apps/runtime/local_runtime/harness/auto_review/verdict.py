"""Validated output contract for the full auto-review decision."""
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

NonEmptyText = Annotated[str, StringConstraints(strict=True, strip_whitespace=True, min_length=1)]


class ReviewVerdict(BaseModel):
    model_config = ConfigDict(extra='forbid')

    verdict: Literal['allow', 'block']
    reason: Annotated[str, StringConstraints(strict=True, strip_whitespace=True)] = Field(
        default='', description='Required for block; omit for allow.',
    )
    category: NonEmptyText

    @model_validator(mode='after')
    def require_block_reason(self) -> 'ReviewVerdict':
        if self.verdict == 'block' and not self.reason:
            raise ValueError('A block verdict requires a non-empty reason')
        return self
