import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LoaderCircleIcon } from 'lucide-react';
import type { GoalUpdate } from 'cairnly-runtime-bindings/api';
import type { GoalStatus } from 'cairnly-runtime-bindings/types';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/ui/dialog';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/ui/form-field';
import { Input } from '@/ui/input';
import { Textarea } from '@/ui/textarea';
import type { GoalUpdateResult } from '@/features/chat/hooks/use-goal-status';
import { GOAL_CONDITION_MAX_LENGTH } from '@/features/chat/composer/goal-command';

type GoalEditDialogProps = {
  goal: GoalStatus;
  onSave: (change: GoalUpdate) => Promise<GoalUpdateResult>;
  onClose: () => void;
};

/** A whole number at least 1, or null when the text is not one. */
function positiveInt(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

/**
 * Edit a goal in place: its condition, how many turns it may take, and its
 * token budget. The rounds already used, the spend and the timer carry over,
 * so raising the turn limit on a goal that hit it is how it gets more room.
 *
 * Only what changed is sent, against the goal it was opened on: if that goal
 * was replaced, cleared or finished meanwhile, the runtime refuses the edit
 * and the dialog says so rather than writing over something else.
 */
export function GoalEditDialog({ goal, onSave, onClose }: GoalEditDialogProps) {
  const { t } = useTranslation('chat');
  const { t: tc } = useTranslation('common');
  const id = useId();
  const [condition, setCondition] = useState(goal.objective);
  const [maxRounds, setMaxRounds] = useState(String(goal.max_rounds));
  const [tokenBudget, setTokenBudget] = useState(goal.max_tokens ? String(goal.max_tokens) : '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const trimmed = condition.trim();
  const rounds = positiveInt(maxRounds);
  const budget = tokenBudget.trim() ? positiveInt(tokenBudget) : null;
  const conditionError = trimmed ? null : t('goal_edit_empty');
  const roundsError = rounds === null ? t('goal_edit_invalid_rounds') : null;
  const budgetError = tokenBudget.trim() && budget === null ? t('goal_edit_invalid_tokens') : null;
  const invalid = Boolean(conditionError || roundsError || budgetError);

  const save = async () => {
    if (invalid || saving) return;
    const change: GoalUpdate = {};
    if (trimmed !== goal.objective.trim()) change.condition = trimmed;
    if (rounds !== null && rounds !== goal.max_rounds) change.maxRounds = rounds;
    // An emptied budget is a request to remove it, which is `null` on the wire.
    if ((budget ?? null) !== (goal.max_tokens ?? null)) change.maxTokens = budget;
    if (Object.keys(change).length === 0) {
      onClose();
      return;
    }
    setSaving(true);
    setError(null);
    const result = await onSave(change);
    setSaving(false);
    if (result.ok) {
      onClose();
      return;
    }
    setError(result.conflict
      ? t('goal_edit_conflict')
      : t('goal_edit_failed', { reason: result.message }));
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-w-md grid-cols-[minmax(0,1fr)]">
        <DialogHeader>
          <DialogTitle>{t('goal_edit_title')}</DialogTitle>
          <DialogDescription>{t('goal_edit_description')}</DialogDescription>
        </DialogHeader>
        <form
          id={`${id}-form`}
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <FieldGroup className="gap-4">
            <Field>
              <FieldLabel htmlFor={`${id}-condition`}>{t('goal_edit_condition')}</FieldLabel>
              <Textarea
                id={`${id}-condition`}
                value={condition}
                maxLength={GOAL_CONDITION_MAX_LENGTH}
                className="min-h-24 resize-y"
                disabled={saving}
                aria-invalid={Boolean(conditionError)}
                onChange={(event) => {
                  setCondition(event.target.value);
                  setError(null);
                }}
              />
              <FieldDescription className="flex justify-between gap-2">
                {conditionError ? <span className="text-destructive">{conditionError}</span> : <span />}
                <span className="tabular-nums">
                  {t('goal_edit_condition_count', { length: condition.length, max: GOAL_CONDITION_MAX_LENGTH })}
                </span>
              </FieldDescription>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <FieldLabel htmlFor={`${id}-rounds`}>{t('goal_edit_max_rounds')}</FieldLabel>
                <Input
                  id={`${id}-rounds`}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  value={maxRounds}
                  disabled={saving}
                  aria-invalid={Boolean(roundsError)}
                  onChange={(event) => {
                    setMaxRounds(event.target.value);
                    setError(null);
                  }}
                />
                {roundsError
                  ? <FieldError>{roundsError}</FieldError>
                  : <FieldDescription>{t('goal_edit_rounds_used', { rounds: goal.rounds })}</FieldDescription>}
              </Field>
              <Field>
                <FieldLabel htmlFor={`${id}-tokens`}>{t('goal_edit_token_budget')}</FieldLabel>
                <Input
                  id={`${id}-tokens`}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  value={tokenBudget}
                  placeholder={t('goal_edit_token_budget_none')}
                  disabled={saving}
                  aria-invalid={Boolean(budgetError)}
                  onChange={(event) => {
                    setTokenBudget(event.target.value);
                    setError(null);
                  }}
                />
                {budgetError
                  ? <FieldError>{budgetError}</FieldError>
                  : (
                    <FieldDescription>
                      {t('goal_edit_tokens_spent', { spent: goal.tokens_spent.toLocaleString('en-US') })}
                    </FieldDescription>
                  )}
              </Field>
            </div>
            {error ? <FieldError role="alert">{error}</FieldError> : null}
          </FieldGroup>
        </form>
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>{tc('cancel')}</Button>
          <Button type="submit" form={`${id}-form`} disabled={invalid || saving}>
            {saving ? <LoaderCircleIcon size="1em" className="animate-spin" /> : null}
            {t('goal_edit_save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
