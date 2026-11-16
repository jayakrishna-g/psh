import { useTranslation } from 'react-i18next';
import {
  FolderTreePicker,
  type ConnectionState,
} from '@/features/files/components/FolderTreePicker';

export type { ConnectionState };

export function RemoteFolderBrowser({
  sessionId,
  initialPath = '~',
  places,
  onSelect,
  onStateChange,
}: {
  sessionId: string;
  initialPath?: string;
  /** Folders on this machine that already hold projects. */
  places?: readonly string[];
  onSelect: (path: string) => void;
  onStateChange?: (state: ConnectionState) => void;
}) {
  const { t } = useTranslation('workspace');
  return (
    <FolderTreePicker
      scope={{ kind: 'ssh-picker', sessionId }}
      initialPath={initialPath}
      places={places}
      selectLabel={t('use_this_folder')}
      onSelect={onSelect}
      onStateChange={onStateChange}
    />
  );
}
