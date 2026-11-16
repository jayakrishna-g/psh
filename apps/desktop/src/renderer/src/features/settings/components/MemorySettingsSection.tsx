import { useTranslation } from 'react-i18next';
import { MemoryBrowser } from '@/features/memory/components/MemoryBrowser';

type MemorySettingsSectionProps = {
  runtimeUrl: string | null;
};

export function MemorySettingsSection({ runtimeUrl }: MemorySettingsSectionProps) {
  const { t } = useTranslation('settings');

  return (
    <MemoryBrowser
      runtimeUrl={runtimeUrl}
      scope="global"
      title={t('memory')}
      description={t('memory_desc')}
      className="h-128 overflow-hidden rounded-xl border border-border/60 bg-card/40 shadow-xs"
    />
  );
}
