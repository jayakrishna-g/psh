import React from 'react';
import { useTranslation } from 'react-i18next';

export function ReviewPanelPlaceholder({ title }: { title: string }) {
  const { t } = useTranslation('chat');
  return (
    <div className="flex h-full flex-col bg-background">
      <div className="flex items-center gap-2 border-b border-border/40 px-2 py-1.5 shrink-0">
        <div className="min-w-0 flex-1 text-xs font-semibold text-foreground">{title}</div>
      </div>
      <div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
        <div className="max-w-sm space-y-2">
          <p>{t('review_panel_coming_soon')}</p>
        </div>
      </div>
    </div>
  );
}
