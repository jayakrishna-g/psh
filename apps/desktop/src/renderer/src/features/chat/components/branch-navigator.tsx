/**
 * BranchNavigator — prev/next arrows and dropdown to navigate message variants.
 */
import { memo, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeftIcon, ChevronRightIcon, LoaderIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { cn } from '@/lib/utils';
import type { StructuredMessage } from 'cairnly-runtime-bindings/structured';

type BranchNavigatorProps = {
  variantCount: number;
  variants?: StructuredMessage[];
  currentMessageId: string;
  currentVariantPosition?: number;
  onLoadVariants?: (messageId: string) => void;
  onSwitchVariant: (messageId: string) => void;
};

export const BranchNavigator = memo(function BranchNavigator({
  variantCount,
  variants,
  currentMessageId,
  currentVariantPosition,
  onLoadVariants,
  onSwitchVariant,
}: BranchNavigatorProps) {
  const { t } = useTranslation('chat');
  const [loading, setLoading] = useState(false);

  const items = variants ?? [];
  const currentIndex = items.findIndex(
    (v) => (v.messageId ?? v.id) === currentMessageId,
  );
  const total = items.length > 0 ? items.length : variantCount;
  const fallbackIndex =
    currentVariantPosition !== undefined
      ? Math.max(1, Math.min(total, currentVariantPosition)) - 1
      : -1;
  const effectiveIndex = currentIndex >= 0 ? currentIndex : fallbackIndex;
  const displayIndex = effectiveIndex >= 0 ? effectiveIndex + 1 : 1;
  const hasPrev = effectiveIndex > 0;
  const hasNext = effectiveIndex >= 0 && effectiveIndex < total - 1;
  const canLazyLoad = !variants && !loading;

  const ensureVariants = useCallback(() => {
    if (variants) return;
    if (!canLazyLoad) return;
    setLoading(true);
    onLoadVariants?.(currentMessageId);
    // Loading state will be cleared when variants arrive via state patch
    setTimeout(() => setLoading(false), 3000);
  }, [variants, canLazyLoad, onLoadVariants, currentMessageId]);

  const handleNavigate = useCallback(
    (direction: 'prev' | 'next') => {
      if (!variants) {
        ensureVariants();
        return;
      }
      const matchedIndex = variants.findIndex(
        (v) => (v.messageId ?? v.id) === currentMessageId,
      );
      const idx = matchedIndex >= 0 ? matchedIndex : fallbackIndex;
      if (idx < 0) return;

      const targetIndex = direction === 'prev' ? idx - 1 : idx + 1;
      const target = variants[targetIndex];
      if (target) {
        onSwitchVariant(target.messageId ?? target.id);
      }
    },
    [variants, currentMessageId, fallbackIndex, ensureVariants, onSwitchVariant],
  );

  // After the hooks: returning earlier would change the hook count between
  // renders when the variant count crosses 1.
  if (variantCount <= 1) return null;

  return (
    <div className="inline-flex items-center gap-0.5 text-muted-foreground select-none">
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="h-5 w-5 p-0 hover:bg-hover rounded-sm"
              disabled={loading || (!canLazyLoad && !hasPrev)}
              onClick={() => handleNavigate('prev')}
              aria-label={t('previous_version')}
            />
          }
        >
          <ChevronLeftIcon className="h-3 w-3" />
        </TooltipTrigger>
        <TooltipContent side="bottom" className="text-xs">
          {t('previous_version')}
        </TooltipContent>
      </Tooltip>

      <DropdownMenu
        onOpenChange={(open) => {
          if (open && canLazyLoad) ensureVariants();
        }}
      >
        <DropdownMenuTrigger
          render={
            <button
              className="inline-flex items-center gap-1 text-xs tabular-nums px-1 py-0.5 rounded hover:bg-hover cursor-pointer"
              aria-label={t('select_version')}
            />
          }
        >
          {loading && <LoaderIcon className="h-3 w-3 animate-spin" />}
          <span>
            {displayIndex}/{total}
          </span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="center" className="max-h-60 overflow-y-auto min-w-44">
          {items.map((variant, idx) => {
            const variantId = variant.messageId ?? variant.id;
            const preview = variant.content
              ? variant.content.length > 60
                ? variant.content.slice(0, 60) + '…'
                : variant.content
              : t('version_number', { number: idx + 1 });
            return (
              <DropdownMenuItem
                key={variantId}
                className={cn(variantId === currentMessageId && 'state-selected font-medium')}
                onClick={() => onSwitchVariant(variantId)}
              >
                <span className="text-xs">
                  {idx + 1}. {preview}
                </span>
                {variant.modelName && (
                  <span className="ml-auto text-xs text-muted-foreground">
                    {variant.modelName}
                  </span>
                )}
              </DropdownMenuItem>
            );
          })}
          {!loading && items.length === 0 && (
            <DropdownMenuItem disabled className="text-xs text-muted-foreground">
              {t('no_variants_available')}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              variant="ghost"
              size="sm"
              className="h-5 w-5 p-0 hover:bg-hover rounded-sm"
              disabled={loading || (!canLazyLoad && !hasNext)}
              onClick={() => handleNavigate('next')}
              aria-label={t('next_version')}
            />
          }
        >
          <ChevronRightIcon className="h-3 w-3" />
        </TooltipTrigger>
        <TooltipContent side="bottom" className="text-xs">
          {t('next_version')}
        </TooltipContent>
      </Tooltip>
    </div>
  );
});
