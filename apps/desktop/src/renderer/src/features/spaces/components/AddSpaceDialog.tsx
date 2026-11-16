import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Check, Loader2, Server } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SPACE_ICONS, type ForceRestartSpaceRequest, type NewSpaceDraft, type SpaceIcon as SpaceIconName, type SpaceSummary } from '@shared/space-types';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/ui/dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/ui/form-field';
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/ui/input-group';
import { Popover, PopoverContent, PopoverTrigger } from '@/ui/popover';
import { ToggleGroup, ToggleGroupItem } from '@/ui/toggle-group';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';
import { Alert, AlertDescription, AlertTitle } from '@/ui/alert';
import { useSpaceNavigation } from '../SpaceNavigationProvider';
import { getElectronAPI } from '@/lib/rpc';
import { SpaceIcon } from './SpaceIcon';
import { SSHWorkspaceSetup } from '@/features/workspace/components/SSHWorkspaceSetup';
import { SshConnectionTerminal } from '@/features/workspace/components/SshConnectionTerminal';
import { useActiveSpace } from '@/providers/space-provider';
import { SpaceConnectionLog } from './SpaceConnectionDialog';
import { ForceRestartSpaceButton } from './ForceRestartSpaceButton';
import { settle } from '@/lib/settle';

/** Machine selection, identity and connection stay in one dialog. Never creates a folder. */
export function AddSpaceDialog({ onClose }: {
  onClose: () => void;
}) {
  const { t } = useTranslation('sidebar');
  const { t: tc } = useTranslation('common');
  const { t: tw } = useTranslation('workspace');
  const { selectSpace, captureSelection } = useSpaceNavigation();
  const { spaces, forceRestartSpace } = useActiveSpace();
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  const id = useId();
  const [customName, setCustomName] = useState<string | null>(null);
  const [suggestedName, setSuggestedName] = useState('');
  const name = customName ?? suggestedName;
  const [icon, setIcon] = useState<SpaceIconName>('server');
  const [iconOpen, setIconOpen] = useState(false);
  const [connectionType, setConnectionType] = useState<NewSpaceDraft['connectionType']>('ssh');
  const [saving, setSaving] = useState(false);
  const [savedId, setSavedId] = useState<string | null>(null);
  const savedSpace = spaces.find(space => space.id === savedId);
  const [connecting, setConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [authentication, setAuthentication] = useState<SpaceSummary | null>(null);
  const [authAttempt, setAuthAttempt] = useState(0);
  const [authError, setAuthError] = useState(false);
  const connectionPending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [returnFocusTo] = useState(() => document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const continued = useRef(false);
  const Setup = SSHWorkspaceSetup;

  const connect = useCallback(async (spaceId: string, forceRequest?: ForceRestartSpaceRequest) => {
    if (connectionPending.current) return;
    connectionPending.current = true;
    setSavedId(spaceId);
    setConnecting(true);
    setConnectionError(null);
    setAuthentication(null);
    const ownsSelection = captureSelection();
    const connected = await settle(async () => {
      if (forceRequest) {
        await forceRestartSpace(forceRequest);
        if (!mounted.current || !ownsSelection()) return;
        continued.current = true;
        onClose();
        return;
      }
      const space = await selectSpace(spaceId, lifetime.current?.signal, undefined, { showConnectionDialog: false });
      if (!mounted.current) return;
      // A newer selection must never be overwritten by this dialog's completion.
      if (!space) { setConnectionError(t('space_connection_superseded')); return; }
      if (!space.connected) throw new Error(space.error || tw('connection_failed'));
      continued.current = true;
      onClose();
    });
    if (!connected.ok && !(forceRequest && !ownsSelection())) {
      const { error } = connected;
      const snapshot = await getElectronAPI().listSpaces().catch(() => null);
      if (mounted.current) {
        const space = snapshot?.spaces.find(space => space.id === spaceId);
        setConnectionError(error instanceof Error ? error.message : String(error));
        if (space?.failure?.interactiveAuthRequired && space.connection) {
          setAuthentication(space);
          setAuthError(false);
          setAuthAttempt(attempt => attempt + 1);
        }
      }
    }
    connectionPending.current = false;
    if (mounted.current) setConnecting(false);
  }, [selectSpace, captureSelection, forceRestartSpace, onClose, t, tw]);

  const details = <fieldset disabled={saving} className="shrink-0 px-5 py-4">
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor={`${id}-name`}>{t('space_name')}</FieldLabel>
        <InputGroup>
          <InputGroupAddon>
            <Popover open={iconOpen} onOpenChange={setIconOpen}>
              <PopoverTrigger render={<Button type="button" variant="ghost" size="icon" className="size-7" aria-label={t('space_icon')} disabled={saving} />}><SpaceIcon name={icon} /></PopoverTrigger>
              <PopoverContent align="start" className="w-auto p-2" aria-label={t('space_icon')}>
                <ToggleGroup type="single" appearance="plain" value={icon} aria-label={t('space_icon')} className="grid grid-cols-4 gap-1"
                  onValueChange={(value) => { if (value) { setIcon(value as SpaceIconName); setIconOpen(false); } }}>
                  {SPACE_ICONS.map(value => <ToggleGroupItem key={value} value={value} aria-label={t(`space_icon_${value}`)} className="size-8 p-0"><SpaceIcon name={value} /></ToggleGroupItem>)}
                </ToggleGroup>
              </PopoverContent>
            </Popover>
          </InputGroupAddon>
          <InputGroupInput id={`${id}-name`} value={name} onChange={event => setCustomName(event.target.value)}
            placeholder={t('space_name_automatic')} maxLength={64} autoComplete="off" />
        </InputGroup>
        <FieldDescription>{t('space_machine_only')}</FieldDescription>
      </Field>
    </FieldGroup>
  </fieldset>;

  return <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
    <DialogContent className="flex w-[calc(100vw-2rem)] max-w-xl max-h-[calc(100dvh-3rem)] flex-col gap-0 overflow-hidden p-0"
      onPointerDownOutside={event => event.preventDefault()}
      onCloseAutoFocus={event => { event.preventDefault(); if (!continued.current && returnFocusTo?.isConnected) returnFocusTo.focus(); }}>
      <DialogHeader className="shrink-0 p-5 pr-12">
        <DialogTitle>{t('add_space')}</DialogTitle>
        <DialogDescription>{t('add_space_description')}</DialogDescription>
      </DialogHeader>
      {savedId ? <>
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto px-5 pb-5">
          <div className="flex items-center gap-2 text-sm"><Check className="size-4" aria-hidden />{t('space_saved')}</div>
          {connecting && <div role="status" className="flex items-center gap-2 text-sm"><Loader2 className="size-4 animate-spin" aria-hidden />{t('space_connecting_runtime')}</div>}
          {connectionError && <Alert variant="destructive"><AlertTitle>{t('space_switch_failed')}</AlertTitle><AlertDescription>{connectionError}</AlertDescription></Alert>}
          {authentication?.connection && <div className="h-52 shrink-0 overflow-hidden rounded-md border">
            <SshConnectionTerminal key={authAttempt} target={{ type: 'ssh', ...authentication.connection }}
              state={authError ? 'error' : 'connecting'} statusLabel={tw(authError ? 'connection_failed' : 'ssh_authenticating')}
              connectingMessage={tw('ssh_terminal_connecting', { host: authentication.connection.host })}
              authenticatedMessage={tw('ssh_terminal_authenticated')} connectedMessage={tw('ssh_terminal_ready')}
              exitedMessage={code => tw('ssh_terminal_exited', { code })} retryLabel={tw('retry')}
              onAuthenticated={() => void connect(savedId)} onExit={() => setAuthError(true)}
              onRetry={() => { setAuthError(false); setAuthAttempt(attempt => attempt + 1); }} />
          </div>}
          {savedSpace && <SpaceConnectionLog space={savedSpace} attempt={authAttempt} pending={connecting} />}
        </div>
        <DialogFooter className="shrink-0 border-t p-4">
          <Button variant="ghost" onClick={onClose}>{tc('close')}</Button>
          {savedSpace && <ForceRestartSpaceButton space={savedSpace} pending={connecting}
            onRestart={request => connect(savedId, request)} />}
          {!authentication && <Button disabled={connecting} onClick={() => void connect(savedId)}>{connecting ? tw('connecting') : t('space_retry_connection')}</Button>}
        </DialogFooter>
      </> : <>
        <FieldGroup className="shrink-0 px-5 pb-4">
          <Field>
            <FieldLabel htmlFor={`${id}-connection`}>{t('space_connection_type')}</FieldLabel>
            <Select value={connectionType} disabled={saving} onValueChange={value => {
              if (value === 'ssh') { setConnectionType(value); setSuggestedName(''); }
            }}>
              <SelectTrigger id={`${id}-connection`}><SelectValue /></SelectTrigger>
              <SelectContent><SelectGroup>
                <SelectItem value="ssh"><span className="flex items-center gap-2"><Server className="size-4" aria-hidden />{t('space_remote_ssh')}</span></SelectItem>
              </SelectGroup></SelectContent>
            </Select>
          </Field>
        </FieldGroup>
        <div className="flex min-h-0 flex-col">
          <Setup intent="space" embedded spacePreferences={{ name: name.trim(), icon }} spaceDetails={details}
            onSuggestedName={setSuggestedName} onBack={onClose} onCancel={onClose} onBusyChange={setSaving}
            onComplete={spaceId => { setSaving(false); void connect(spaceId); }} />
        </div>
      </>}
    </DialogContent>
  </Dialog>;
}
