import { useTranslation } from 'react-i18next';
import { ToolDiffStat, ToolRowMetaText } from './tool-row';
import type { ToolRowModel } from './tool-row-model';

/** Trailing facts on a tool row, most specific first. */
export function ToolRowMeta({ model }: { model: ToolRowModel }) {
  const { t } = useTranslation('chat');
  return (
    <>
      {model.diff && <ToolDiffStat added={model.diff.added} removed={model.diff.removed} />}
      {model.resultCount && (
        <ToolRowMetaText>
          {model.resultCount.count === 0
            ? t('tool_no_results')
            : t(`tool_count_${model.resultCount.unit}`, { count: model.resultCount.count })}
        </ToolRowMetaText>
      )}
      {model.todoProgress && (
        <ToolRowMetaText>{t('tool_todos_progress', model.todoProgress)}</ToolRowMetaText>
      )}
      {model.exitCode !== null && (
        <ToolRowMetaText tone="destructive">{t('tool_exit_code', { code: model.exitCode })}</ToolRowMetaText>
      )}
      {model.failed && model.exitCode === null && !model.stopped && (
        <ToolRowMetaText tone="destructive">{t('tool_failed')}</ToolRowMetaText>
      )}
      {model.stopped && <ToolRowMetaText>{model.stopped}</ToolRowMetaText>}
    </>
  );
}
