import { useCallback, useContext, type ComponentProps, type ComponentPropsWithoutRef, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Undo2Icon } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/ui/tooltip';
import { revealSettingsTarget, SearchTargetContext, settingElementId } from '../lib/settings-search-target';

/**
 * T3 Code's settings layout (apps/web/src/components/settings/settingsLayout.tsx
 * and SettingsGroup.tsx @ b5a226e4, MIT): a readable column of sections, each
 * a quiet title over a card of rows divided by hairlines; a row is a title, a
 * description and its control, with a reset button once it differs from the
 * default. Cairnly's scope and search machinery is left out.
 */

/**
 * Search lands on a setting by id: the page names the setting it opened for,
 * and the row or section carrying that `searchId` scrolls itself to the centre,
 * takes focus and pulses once it renders, even when it appears only after its
 * data loads (T3 Code's settings search).
 */

type SettingsSearchTargetValue = ComponentProps<typeof SearchTargetContext.Provider>['value'];

/**
 * Supplies the setting a search is heading for. A wrapper rather than
 * `SearchTargetContext.Provider` itself: this file also exports components, and
 * a bare re-export of a non-component stops fast refresh working for them.
 */
export function SettingsSearchTargetProvider({
  value,
  children,
}: {
  value: SettingsSearchTargetValue;
  children?: ReactNode;
}) {
  return <SearchTargetContext.Provider value={value}>{children}</SearchTargetContext.Provider>;
}

function useSettingsSearchTarget<T extends HTMLElement>(searchId: string | undefined) {
  const { targetId, onTargetHandled } = useContext(SearchTargetContext);
  const isTarget = searchId !== undefined && searchId === targetId;
  return useCallback(
    (target: T | null) => {
      if (!target || !isTarget) return;
      revealSettingsTarget(target);
      onTargetHandled();
    },
    [isTarget, onTargetHandled],
  );
}

/** The page column every settings page sits in. */
export function SettingsPageContainer({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return <div className={cn('mx-auto flex w-full max-w-4xl flex-col gap-8 px-6 pt-6 pb-12', className)} {...props} />;
}

export function SettingsGroup({
  variant = 'grouped',
  className,
  ...props
}: ComponentPropsWithoutRef<'div'> & { variant?: 'grouped' | 'plain' }) {
  return (
    <div
      {...props}
      className={cn(
        'relative overflow-visible text-foreground',
        variant === 'grouped'
          ? 'rounded-xl border border-border/60 bg-card/40 shadow-xs [&>*+*]:border-t [&>*+*]:border-border/50'
          : 'space-y-1',
        className,
      )}
    />
  );
}

export function SettingsSection({
  title,
  description,
  hideTitle = false,
  headerAction,
  variant = 'grouped',
  searchId,
  children,
  className,
  ...props
}: Omit<ComponentPropsWithoutRef<'section'>, 'title'> & {
  title: string;
  /** A line under the title, for what the whole group is about. */
  description?: ReactNode;
  hideTitle?: boolean;
  headerAction?: ReactNode;
  variant?: 'grouped' | 'plain';
  /** Makes the section a settings-search destination. */
  searchId?: string;
  children: ReactNode;
}) {
  const targetRef = useSettingsSearchTarget<HTMLElement>(searchId);
  return (
    <section
      {...props}
      ref={targetRef}
      id={searchId ? settingElementId(searchId) : props.id}
      tabIndex={searchId ? -1 : undefined}
      className={cn(!hideTitle && 'space-y-2.5', 'outline-none', className)}
    >
      {hideTitle ? (
        <h2 className="sr-only">{title}</h2>
      ) : (
        <div className="flex min-h-7 items-start justify-between gap-4 px-3 sm:px-4">
          <div className="min-w-0">
            <h2 className="flex min-h-7 items-center text-sm font-normal text-foreground/70">{title}</h2>
            {description ? <p className="max-w-2xl pb-1 text-xs leading-normal text-muted-foreground/80">{description}</p> : null}
          </div>
          <div className="flex min-h-7 shrink-0 items-center justify-end gap-2">{headerAction}</div>
        </div>
      )}
      <SettingsGroup variant={variant}>{children}</SettingsGroup>
    </section>
  );
}

export function SettingsRow({
  title,
  description,
  resetAction,
  control,
  searchId,
  children,
  className,
  ...props
}: Omit<ComponentPropsWithoutRef<'div'>, 'title'> & {
  title: ReactNode;
  description?: ReactNode;
  resetAction?: ReactNode;
  control?: ReactNode;
  /** Makes the row a settings-search destination. */
  searchId?: string;
  children?: ReactNode;
}) {
  const targetRef = useSettingsSearchTarget<HTMLDivElement>(searchId);
  return (
    <div
      {...props}
      ref={targetRef}
      id={searchId ? settingElementId(searchId) : props.id}
      tabIndex={searchId ? -1 : undefined}
      data-slot="settings-row"
      className={cn('@container/settings-row px-3 outline-none sm:px-4', children ? 'pt-3 pb-3' : 'py-3', className)}
    >
      <div className="flex flex-col gap-3 @min-[32rem]/settings-row:grid @min-[32rem]/settings-row:grid-cols-[minmax(0,1fr)_minmax(10rem,auto)] @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:gap-8">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <h3 className="text-sm font-medium text-foreground">{title}</h3>
            <span className="inline-flex size-5 shrink-0 items-center justify-center">{resetAction}</span>
          </div>
          {description ? <p className="max-w-xl text-xs leading-normal text-muted-foreground/80">{description}</p> : null}
        </div>
        {control ? (
          <div className="flex w-full min-w-0 shrink-0 items-center gap-2 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:justify-end">
            {control}
          </div>
        ) : null}
      </div>
      {children}
    </div>
  );
}

/** The undo arrow beside a row's title, shown only while the value differs from its default. */
export function SettingResetButton({ label, onClick }: { label: string; onClick: () => void }) {
  const { t } = useTranslation('settings');
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="size-5 text-muted-foreground"
            aria-label={t('reset_setting', { name: label })}
            onClick={(event) => {
              event.stopPropagation();
              onClick();
            }}
          />
        }
      >
        <Undo2Icon className="size-3" aria-hidden />
      </TooltipTrigger>
      <TooltipContent side="top">{t('reset_to_default')}</TooltipContent>
    </Tooltip>
  );
}

/** T3's settings slider: the value in a chip, then a native range styled by `.settings-slider`. */
export function SettingsSlider({
  id,
  label,
  value,
  min,
  max,
  step,
  unit = '%',
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  onChange: (value: number) => void;
}) {
  const ratio = (value - min) / (max - min);
  const style = {
    '--settings-slider-progress': `${ratio * 100}%`,
    '--settings-slider-fill-offset': `${0.5 - ratio}rem`,
  } as CSSProperties;
  return (
    <div className="flex w-full items-center gap-3 sm:w-52">
      <output
        htmlFor={id}
        className="min-w-12 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
      >
        {value}{unit}
      </output>
      <input
        id={id}
        type="range"
        aria-label={label}
        className="settings-slider min-w-0 flex-1"
        min={min}
        max={max}
        step={step}
        value={value}
        style={style}
        onChange={(event) => {
          const next = Number(event.currentTarget.value);
          if (Number.isFinite(next) && next >= min && next <= max) onChange(next);
        }}
      />
    </div>
  );
}
