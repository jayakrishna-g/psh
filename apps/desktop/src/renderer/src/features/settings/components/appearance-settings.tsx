import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { getElectronAPI } from '@/lib/rpc';
import { changeAppLanguage } from '@/lib/i18n';
import {
  applyCjkFont,
  applyMonoFont,
  applySansFont,
  CJK_FONTS,
  CODE_TEXT_SIZES,
  DEFAULT_CODE_TEXT_SIZE,
  DEFAULT_FONT_PREFS,
  DEFAULT_INTERFACE_TEXT_SIZE,
  getSavedCodeSize,
  getSavedFontPrefs,
  getSavedFontSmoothing,
  getSavedTextSize,
  INTERFACE_TEXT_SIZES,
  MONO_FONTS,
  SANS_FONTS,
  saveCodeSize,
  saveFontSmoothing,
  saveTextSize,
  type FontOption,
} from '@/lib/fonts';
import { DEFAULT_APPEARANCE_CONTRAST, MAX_APPEARANCE_CONTRAST, MIN_APPEARANCE_CONTRAST } from '@/lib/theme/project';
import { useTheme } from '@/lib/theme/store';
import { useMessageLayout, useShowToolIcons } from '@/features/settings/lib/transcript-preferences';
import {
  CHAT_WIDTHS,
  DEFAULT_APPEARANCE,
  MAX_GLASS_OPACITY,
  MESSAGE_LAYOUTS,
  MIN_GLASS_OPACITY,
  useRendererPreferencesStore,
  type ChatWidth,
  type UiLanguagePreference,
} from '@/state/preferences-store';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';
import { Switch } from '@/ui/switch';
import { ToggleGroup, ToggleGroupItem } from '@/ui/toggle-group';
import { SettingResetButton, SettingsRow, SettingsSection, SettingsSlider } from './settings-layout';
import { useSettingsSearchTargetId } from '../lib/settings-search-target';

/**
 * Settings → Appearance's Interface section, as T3 Code's: contrast, glass
 * opacity and chat width, then the transcript and language choices Cairnly adds.
 */
export function InterfaceSettings() {
  const { t } = useTranslation('settings');
  const theme = useTheme();
  const appearance = useRendererPreferencesStore((state) => state.appearance);
  const patchAppearance = useRendererPreferencesStore((state) => state.patchAppearance);
  const messageLayout = useMessageLayout();
  const showToolIcons = useShowToolIcons();
  const patchTranscript = useRendererPreferencesStore((state) => state.patchTranscript);
  const language = useRendererPreferencesStore((state) => state.language);
  const setLanguage = useRendererPreferencesStore((state) => state.setLanguage);

  return (
    <SettingsSection id="appearance-interface" title={t('interface_section')}>
      <SettingsRow
        searchId="appearance-contrast"
        title={t('theme_contrast')}
        description={t('theme_contrast_description')}
        resetAction={theme.contrast !== DEFAULT_APPEARANCE_CONTRAST
          ? <SettingResetButton label={t('theme_contrast')} onClick={() => theme.setAppearanceContrast(DEFAULT_APPEARANCE_CONTRAST)} />
          : null}
        control={(
          <SettingsSlider id="appearance-contrast" label={t('theme_contrast')} value={theme.contrast}
            min={MIN_APPEARANCE_CONTRAST} max={MAX_APPEARANCE_CONTRAST} step={5} onChange={theme.setAppearanceContrast} />
        )}
      />
      <SettingsRow
        searchId="glass-opacity"
        title={t('glass_opacity')}
        description={t('glass_opacity_desc')}
        resetAction={appearance.glassOpacity !== DEFAULT_APPEARANCE.glassOpacity
          ? <SettingResetButton label={t('glass_opacity')} onClick={() => patchAppearance({ glassOpacity: DEFAULT_APPEARANCE.glassOpacity })} />
          : null}
        control={(
          <SettingsSlider id="glass-opacity" label={t('glass_opacity')} value={appearance.glassOpacity}
            min={MIN_GLASS_OPACITY} max={MAX_GLASS_OPACITY} step={5} onChange={(glassOpacity) => patchAppearance({ glassOpacity })} />
        )}
      />
      <SettingsRow
        searchId="chat-width"
        title={t('chat_width')}
        description={t('chat_width_desc')}
        resetAction={appearance.chatWidth !== DEFAULT_APPEARANCE.chatWidth
          ? <SettingResetButton label={t('chat_width')} onClick={() => patchAppearance({ chatWidth: DEFAULT_APPEARANCE.chatWidth })} />
          : null}
        control={(
          <Select value={appearance.chatWidth} onValueChange={(value) => patchAppearance({ chatWidth: value as ChatWidth })}>
            <SelectTrigger className="h-8 w-full text-sm sm:w-40" aria-label={t('chat_width')}><SelectValue /></SelectTrigger>
            <SelectContent align="end">
              {CHAT_WIDTHS.map((width) => <SelectItem key={width} value={width}>{t(`chat_width_${width}`)}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
      />
      <SettingsRow
        searchId="composer-minimize"
        title={t('composer_minimize')}
        description={t('composer_minimize_desc')}
        resetAction={appearance.composerMinimize !== DEFAULT_APPEARANCE.composerMinimize
          ? <SettingResetButton label={t('composer_minimize')} onClick={() => patchAppearance({ composerMinimize: DEFAULT_APPEARANCE.composerMinimize })} />
          : null}
        control={<Switch checked={appearance.composerMinimize} onCheckedChange={(checked) => patchAppearance({ composerMinimize: checked })} aria-label={t('composer_minimize')} />}
      />
      <SettingsRow
        searchId="message-layout"
        title={t('message_layout')}
        description={t('message_layout_desc')}
        control={(
          <ToggleGroup type="single" variant="segmented" size="sm" value={messageLayout} aria-label={t('message_layout')}
            onValueChange={(value) => { if (value === 'sides' || value === 'stacked') patchTranscript({ messageLayout: value }); }}>
            {MESSAGE_LAYOUTS.map((layout) => <ToggleGroupItem key={layout} value={layout}>{t(`message_layout_${layout}`)}</ToggleGroupItem>)}
          </ToggleGroup>
        )}
      />
      <SettingsRow
        searchId="show-tool-icons"
        title={t('show_tool_icons')}
        description={t('show_tool_icons_desc')}
        control={<Switch checked={showToolIcons} onCheckedChange={(checked) => patchTranscript({ showToolIcons: checked })} aria-label={t('show_tool_icons')} />}
      />
      <SettingsRow
        searchId="language"
        title={t('language')}
        control={(
          <Select value={language} onValueChange={(value) => {
            const next: UiLanguagePreference = value === 'en' || value === 'zh-CN' ? value : 'auto';
            setLanguage(next);
            void changeAppLanguage(next);
          }}>
            <SelectTrigger className="h-8 w-full text-sm sm:w-48" aria-label={t('language')}><SelectValue /></SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="auto">{t('language_auto')}</SelectItem>
              <SelectItem value="en">{t('language_en')}</SelectItem>
              <SelectItem value="zh-CN">{t('language_zh_cn')}</SelectItem>
            </SelectContent>
          </Select>
        )}
      />
    </SettingsSection>
  );
}

const TYPOGRAPHY_ADVANCED_STORAGE_KEY = 'cairnly:typography-advanced';

function readAdvanced(): boolean {
  try {
    return localStorage.getItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

/**
 * T3 Code's Typography section: in its simple form the interface font and the
 * monospace font, each with its size and a preview; Advanced adds the Chinese
 * font and, on macOS, font smoothing. Cairnly's fonts are the bundled presets
 * rather than T3's free-text families.
 */
export function TypographySettings() {
  const { t } = useTranslation('settings');
  const [advanced, setAdvancedState] = useState(readAdvanced);
  // A search for an Advanced row opens Advanced so the row can be revealed.
  const searchTarget = useSettingsSearchTargetId();
  if (!advanced && (searchTarget === 'font-chinese' || searchTarget === 'font-smoothing')) setAdvancedState(true);
  const setAdvanced = (next: boolean) => {
    setAdvancedState(next);
    try {
      localStorage.setItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY, String(next));
    } catch {
      // The choice lasts until the page closes.
    }
  };
  const [fonts, setFonts] = useState(getSavedFontPrefs);
  const [textSize, setTextSize] = useState(getSavedTextSize);
  const [codeSize, setCodeSize] = useState(getSavedCodeSize);
  const [smoothing, setSmoothing] = useState(getSavedFontSmoothing);
  const offersSmoothing = getElectronAPI().platform === 'darwin';

  return (
    <SettingsSection
      id="typography"
      title={t('typography_section')}
      headerAction={(
        <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-muted-foreground">
          {t('typography_advanced')}
          <Switch checked={advanced} onCheckedChange={(checked) => setAdvanced(checked === true)} aria-label={t('typography_advanced_label')} />
        </label>
      )}
    >
      <FontRow
        searchId="font-interface"
        title={t('sans')}
        description={t('interface_font_desc')}
        options={SANS_FONTS}
        value={fonts.sansFont}
        onValueChange={(sansFont) => { applySansFont(sansFont); setFonts({ ...fonts, sansFont }); }}
        sizes={INTERFACE_TEXT_SIZES}
        size={textSize}
        sizeLabel={t('text_size')}
        onSizeChange={(px) => { saveTextSize(px); setTextSize(px); }}
        isDefault={fonts.sansFont === DEFAULT_FONT_PREFS.sansFont && textSize === DEFAULT_INTERFACE_TEXT_SIZE}
        onReset={() => {
          applySansFont(DEFAULT_FONT_PREFS.sansFont);
          saveTextSize(DEFAULT_INTERFACE_TEXT_SIZE);
          setFonts({ ...fonts, sansFont: DEFAULT_FONT_PREFS.sansFont });
          setTextSize(DEFAULT_INTERFACE_TEXT_SIZE);
        }}
        preview={<p className="font-sans text-sm leading-relaxed text-foreground">{t('interface_font_preview')}</p>}
      />
      <FontRow
        searchId="font-code"
        title={t('monospace')}
        description={t('monospace_font_desc')}
        options={MONO_FONTS}
        value={fonts.monoFont}
        onValueChange={(monoFont) => { applyMonoFont(monoFont); setFonts({ ...fonts, monoFont }); }}
        sizes={CODE_TEXT_SIZES}
        size={codeSize}
        sizeLabel={t('code_font_size')}
        onSizeChange={(px) => { saveCodeSize(px); setCodeSize(px); }}
        isDefault={fonts.monoFont === DEFAULT_FONT_PREFS.monoFont && codeSize === DEFAULT_CODE_TEXT_SIZE}
        onReset={() => {
          applyMonoFont(DEFAULT_FONT_PREFS.monoFont);
          saveCodeSize(DEFAULT_CODE_TEXT_SIZE);
          setFonts({ ...fonts, monoFont: DEFAULT_FONT_PREFS.monoFont });
          setCodeSize(DEFAULT_CODE_TEXT_SIZE);
        }}
        preview={(
          <pre className="overflow-x-auto font-mono leading-relaxed text-foreground" style={{ fontSize: 'var(--font-size-code)' }}>
            {'export function formatUser(user: User) {\n  return `${user.name} <${user.email}>`; // 0O 1lI\n}'}
          </pre>
        )}
      />
      {advanced && (
        <SettingsRow
          searchId="font-chinese"
          title={t('font_chinese')}
          description={t('chinese_font_desc')}
          resetAction={fonts.cjkFont !== DEFAULT_FONT_PREFS.cjkFont
            ? <SettingResetButton label={t('font_chinese')} onClick={() => { applyCjkFont(DEFAULT_FONT_PREFS.cjkFont); setFonts({ ...fonts, cjkFont: DEFAULT_FONT_PREFS.cjkFont }); }} />
            : null}
          control={(
            <FontSelect label={t('font_chinese')} options={CJK_FONTS} value={fonts.cjkFont}
              onValueChange={(cjkFont) => { applyCjkFont(cjkFont); setFonts({ ...fonts, cjkFont }); }} />
          )}
        />
      )}
      {advanced && offersSmoothing && (
        <SettingsRow
          searchId="font-smoothing"
          title={t('font_smoothing')}
          description={t('font_smoothing_desc')}
          resetAction={!smoothing
            ? <SettingResetButton label={t('font_smoothing')} onClick={() => { saveFontSmoothing(true); setSmoothing(true); }} />
            : null}
          control={<Switch checked={smoothing} onCheckedChange={(on) => { saveFontSmoothing(on); setSmoothing(on); }} aria-label={t('font_smoothing')} />}
        />
      )}
    </SettingsSection>
  );
}

function FontSelect({ label, options, value, onValueChange }: {
  label: string;
  options: FontOption[];
  value: string;
  onValueChange: (name: string) => void;
}) {
  return (
    <Select value={value} onValueChange={onValueChange}>
      <SelectTrigger className="h-8 min-w-0 flex-1 text-sm sm:w-44 sm:flex-none" aria-label={label}><SelectValue /></SelectTrigger>
      <SelectContent align="end">
        {options.map((option) => (
          <SelectItem key={option.name} value={option.name}>
            <span style={{ fontFamily: option.value }}>{option.label}</span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function FontRow({
  searchId,
  title,
  description,
  options,
  value,
  onValueChange,
  sizes,
  size,
  sizeLabel,
  onSizeChange,
  isDefault,
  onReset,
  preview,
}: {
  title: string;
  description: string;
  options: FontOption[];
  value: string;
  onValueChange: (name: string) => void;
  sizes: number[];
  size: number;
  sizeLabel: string;
  onSizeChange: (px: number) => void;
  isDefault: boolean;
  onReset: () => void;
  preview: ReactNode;
  searchId: string;
}) {
  const { t } = useTranslation('settings');
  return (
    <SettingsRow
      searchId={searchId}
      title={title}
      description={description}
      resetAction={isDefault ? null : <SettingResetButton label={title} onClick={onReset} />}
      control={(
        <div className="flex w-full items-center gap-2 sm:w-auto">
          <FontSelect label={title} options={options} value={value} onValueChange={onValueChange} />
          <Select value={String(size)} onValueChange={(next) => onSizeChange(Number(next))}>
            <SelectTrigger className="h-8 w-22 shrink-0 text-sm" aria-label={sizeLabel}><SelectValue /></SelectTrigger>
            <SelectContent align="end">
              {sizes.map((px) => <SelectItem key={px} value={String(px)}>{t('text_size_px', { size: px })}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      )}
    >
      <div className="mt-3 rounded-lg border border-border bg-background px-3 py-2">{preview}</div>
    </SettingsRow>
  );
}
