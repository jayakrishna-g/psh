/**
 * The system file manager, named the way each platform names it: Finder on
 * macOS, File Explorer on Windows, and a generic name on Linux, where it
 * depends on the desktop environment.
 */
export type ShowInFileManagerKey = 'show_in_finder' | 'show_in_explorer' | 'show_in_file_manager';

export function showInFileManagerKey(platform: string): ShowInFileManagerKey {
  if (platform === 'darwin') return 'show_in_finder';
  if (platform === 'win32') return 'show_in_explorer';
  return 'show_in_file_manager';
}
