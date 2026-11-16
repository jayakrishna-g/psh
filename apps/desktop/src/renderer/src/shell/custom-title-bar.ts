import { getElectronAPI } from '@/lib/rpc';

/** Whether the window draws its own title bar: Windows always, macOS only when forced. */
export function shouldUseCustomTitleBar(): boolean {
  try {
    return Boolean(getElectronAPI().customTitleBar);
  } catch {
    return false;
  }
}
