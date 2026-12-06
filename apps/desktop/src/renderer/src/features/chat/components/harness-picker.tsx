import { useMemo } from 'react';
import { SparklesIcon, SquareTerminalIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { HarnessDescriptor } from 'cairnly-runtime-bindings/types';
import { AgentMark } from './agent-mark';
import { ComposerOptionSelect } from './composer-option-select';

type Props = {
  harnesses: HarnessDescriptor[];
  value: string;
  onChange: (id: string) => void;
  locked: boolean;
  disabled: boolean;
  size?: 'default' | 'compact';
};

/** Which agent runs the chat: Cairnly's own, or an external one such as Qoder. */
export function HarnessPicker({ harnesses, value, onChange, locked, disabled, size }: Props) {
  const { t } = useTranslation('chat');
  const options = useMemo(
    () => harnesses.map(harness => ({
      value: harness.id,
      icon: harness.kind === 'native' ? SparklesIcon : SquareTerminalIcon,
      mark: <AgentMark harnessId={harness.id} icon={harness.icon} />,
      label: harness.label,
      description: harness.kind === 'native'
        ? t('composer_harness_cairnly_description')
        : t('composer_harness_acp_description', { harness: harness.label }),
      unavailable: harness.available ? null : harness.reason ?? t('composer_harness_missing'),
    })),
    [harnesses, t],
  );
  if (harnesses.length <= 1 && value === 'cairnly') return null;
  return (
    <ComposerOptionSelect
      value={value}
      options={options}
      onChange={onChange}
      ariaLabel={t('composer_harness')}
      heading={t('composer_harness')}
      disabled={locked || disabled}
      size={size}
      title={locked ? t('composer_harness_locked') : undefined}
    />
  );
}
