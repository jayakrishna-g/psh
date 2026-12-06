import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { MAX_PET_ATTACHMENTS, MAX_PET_ATTACHMENT_BYTES, type PetPanel } from '@shared/desktop-pet-types';
import type { PetSurfaceProps } from './PetSurface';
import { PetToolbar } from './PetToolbar';
import { PetQuickChat } from './PetQuickChat';
import { PetNotificationsPanel } from './PetNotificationsPanel';
import { settle } from '@/lib/settle';

type Props = Pick<PetSurfaceProps,
  'notifications' | 'activityKnown' | 'onSubmitPrompt'> & {
  panel: PetPanel;
  menuOpen: boolean;
  notificationCount: number;
  changePanel: (panel: PetPanel) => Promise<void>;
  onPromptResult: (accepted: boolean) => void;
  sendingRef: MutableRefObject<boolean>;
  panelError: boolean;
  onOpenNotification: NonNullable<PetSurfaceProps['onOpenNotification']>;
};

/** Mount lazily, then hide instead of destroying drafts, selection and scroll state. */
function RetainedPanel({ active, children, className }: { active: boolean; children: ReactNode; className?: string }) {
  const [opened, setOpened] = useState(active);
  useEffect(() => { if (active) setOpened(true); }, [active]);
  return opened || active ? <div hidden={!active} className={className}>{children}</div> : null;
}

/** Draft edits stay below the mascot and persistent-conversation render boundaries. */
export const PetControls = memo(function PetControls({ panel, menuOpen, notificationCount,
  changePanel, onPromptResult, sendingRef, panelError,
  notifications, activityKnown, onOpenNotification, onSubmitPrompt }: Props) {
  const [draft, setDraft] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [attachmentError, setAttachmentError] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState(false);
  const selectedPanel = useRef(panel);
  useLayoutEffect(() => {
    selectedPanel.current = panel;
  });
  const openChat = useCallback(() => { void changePanel('chat'); }, [changePanel]);
  const close = useCallback(() => { void changePanel(null); }, [changePanel]);
  const toggleNotifications = useCallback(() => {
    void changePanel(selectedPanel.current === 'notifications' ? null : 'notifications');
  }, [changePanel]);
  const changeAppShot = useCallback((open: boolean) => {
    void changePanel(open ? 'app-shot' : 'chat');
  }, [changePanel]);
  const removeFile = useCallback((index: number) => {
    setFiles((current) => current.filter((_, i) => i !== index));
  }, []);
  const attachFiles = useCallback((added: readonly File[]) => {
    if (sendingRef.current) return false;
    const next = [...files, ...added];
    if (next.length > MAX_PET_ATTACHMENTS || next.reduce((size, file) => size + file.size, 0) > MAX_PET_ATTACHMENT_BYTES) {
      setAttachmentError(true); return false;
    }
    setFiles(next); setAttachmentError(false); return true;
  }, [files, sendingRef]);
  const submitPrompt = useCallback(async () => {
    if (sendingRef.current || (!draft.trim() && !files.length) || !onSubmitPrompt) return;
    sendingRef.current = true; setSending(true); setSendError(false);
    const sent = await settle(async () => {
      const accepted = await onSubmitPrompt(draft, files);
      if (accepted) {
        setDraft(''); setFiles([]); setAttachmentError(false);
      } else setSendError(true);
      onPromptResult(accepted);
    });
    if (!sent.ok) {
      setSendError(true); onPromptResult(false);
    }
    sendingRef.current = false; setSending(false);
  }, [draft, files, onSubmitPrompt, onPromptResult, sendingRef]);
  const chatActive = panel === 'chat' || panel === 'app-shot';
  return <div className="cairnling-quick-controls" data-open={menuOpen || panel !== null || notificationCount > 0}>
    <PetToolbar notificationCount={notificationCount} notificationsOpen={panel === 'notifications'} onOpenChat={openChat}
      onNotifications={toggleNotifications} />
    <RetainedPanel active={chatActive} className="mt-2">
      <PetQuickChat active={chatActive} draft={draft} onDraft={setDraft} onSubmit={submitPrompt}
        files={files} onFiles={attachFiles} onRemoveFile={removeFile} attachmentError={attachmentError}
        appShotOpen={panel === 'app-shot'} onAppShotOpenChange={changeAppShot}
        sending={sending} error={sendError || panelError} onClose={close} />
    </RetainedPanel>
    <RetainedPanel active={panel === 'notifications'}>
      <PetNotificationsPanel active={panel === 'notifications'} activityKnown={activityKnown} notifications={notifications}
        onOpen={onOpenNotification} onClose={close} />
    </RetainedPanel>
  </div>;
});
