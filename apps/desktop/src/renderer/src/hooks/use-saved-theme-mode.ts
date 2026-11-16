import { useEffect, useState } from 'react';
import { APP_COLOR_MODE_APPLIED_EVENT, getSavedMode, type Mode } from '@/lib/themes';

/** The saved theme mode, following each change, from Settings or the View menu. */
export function useSavedThemeMode(): Mode {
  const [mode, setMode] = useState<Mode>(getSavedMode);
  useEffect(() => {
    const onApplied = () => setMode(getSavedMode());
    window.addEventListener(APP_COLOR_MODE_APPLIED_EVENT, onApplied);
    return () => window.removeEventListener(APP_COLOR_MODE_APPLIED_EVENT, onApplied);
  }, []);
  return mode;
}
