import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, FileUp, LoaderCircle, Plus, ScanLine, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/ui/button';
import { InputGroup, InputGroupAddon, InputGroupTextarea } from '@/ui/input-group';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/ui/dropdown-menu';
import { AppShotDialog } from '@/features/chat/components/app-shot-dialog';
import { MENU_SURFACE_CLASS } from '@/ui/menu-surface';
import { cn } from '@/lib/utils';

export const PetQuickChat = memo(function PetQuickChat({ active = true, draft, onDraft, onSubmit, onClose, sending, error,
  files, onFiles, onRemoveFile, attachmentError, appShotOpen, onAppShotOpenChange }: {
  active?: boolean; draft: string; onDraft: (draft: string) => void; onSubmit: () => void;
  onClose: () => void; sending: boolean; error: boolean;
  files: readonly File[]; onFiles: (files: readonly File[]) => boolean;
  onRemoveFile: (index: number) => void; attachmentError: boolean;
  appShotOpen: boolean; onAppShotOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation('settings');
  const { t: tc } = useTranslation('chat');
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const canSubmit = !sending && Boolean(draft.trim() || files.length);
  // The panel stays mounted while hidden, but its portaled menu would not hide
  // with it, and as a modal menu it would leave the rest of the Pet inert.
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => { if (active) input.current?.focus({ preventScroll: true }); else setMenuOpen(false); }, [active]);
  const shotChange = useRef(onAppShotOpenChange);
  const addFiles = useRef(onFiles);
  useLayoutEffect(() => {
    shotChange.current = onAppShotOpenChange;
    addFiles.current = onFiles;
  });
  const changeShot = useCallback((open: boolean) => shotChange.current(open), []);
  const attachShot = useCallback((file: File) => addFiles.current([file]), []);
  return <>
    <form className="cairnling-quick-form" aria-label={t('pet_start_chat')}
      onSubmit={(event) => { event.preventDefault(); if (canSubmit) onSubmit(); }}>
      <input ref={fileInput} type="file" multiple className="hidden" aria-label={t('pet_upload_files')}
        onChange={(event) => { if (event.target.files) onFiles(Array.from(event.target.files)); event.target.value = ''; }} />
      <InputGroup className={cn(MENU_SURFACE_CLASS, 'cairnling-composer rounded-[28px] p-1')}>
        <InputGroupTextarea ref={input} value={draft} onChange={(event) => onDraft(event.target.value)}
          placeholder={t('pet_prompt_placeholder')} aria-label={t('pet_prompt_placeholder')} maxLength={32000}
          rows={1} maxHeight={80} disabled={sending}
          onPaste={(event) => { if (event.clipboardData.files.length) { event.preventDefault(); onFiles(Array.from(event.clipboardData.files)); } }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (!sending) onClose(); }
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault(); if (canSubmit) onSubmit();
            }
          }} />
        <InputGroupAddon align="inline-start">
          <DropdownMenu open={active && menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger
              render={
                <Button type="button" variant="ghost" size="icon-sm" disabled={sending}
                  aria-label={t('pet_add_attachments')} />
              }
            ><Plus data-icon aria-hidden /></DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="start">
              <DropdownMenuItem onSelect={() => fileInput.current?.click()}><FileUp aria-hidden />{t('pet_upload_files')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => changeShot(true)}><ScanLine aria-hidden />{tc('app_shot_title')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </InputGroupAddon>
        <InputGroupAddon align="inline-end">
          <Button type="button" variant="ghost" size="icon-sm" disabled={sending} aria-label={tc('app_shot_title')}
            onClick={() => changeShot(true)}><ScanLine data-icon aria-hidden /></Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={t('pet_close_composer')} onClick={onClose} disabled={sending}><X data-icon aria-hidden /></Button>
          <Button type="submit" size="icon" className="shrink-0 rounded-full" disabled={!canSubmit} aria-label={t(sending ? 'pet_sending' : 'pet_send')}>
            {sending ? <LoaderCircle data-icon className="animate-spin motion-reduce:animate-none" aria-hidden /> : <ArrowUp data-icon aria-hidden />}
          </Button>
        </InputGroupAddon>
      </InputGroup>
      {files.length > 0 && <ul className="mt-2 flex max-h-16 flex-wrap gap-1 overflow-y-auto px-1">
        {files.map((file, index) => <li key={index} className="flex max-w-full items-center gap-1 rounded-md border bg-background px-2 text-xs text-foreground">
          <span className="max-w-52 truncate">{file.name}</span>
          <Button type="button" variant="ghost" size="icon-xs" disabled={sending} aria-label={t('pet_remove_attachment', { name: file.name })}
            onClick={() => onRemoveFile(index)}><X data-icon aria-hidden /></Button>
        </li>)}
      </ul>}
      {(error || attachmentError) && <p className={cn(MENU_SURFACE_CLASS, 'cairnling-send-error')} role="alert">{t(attachmentError ? 'pet_attachment_failed' : 'pet_send_failed')}</p>}
    </form>
    <AppShotDialog open={active && appShotOpen} onOpenChange={changeShot} onAttach={attachShot} disabled={sending || !active} />
  </>;
});
