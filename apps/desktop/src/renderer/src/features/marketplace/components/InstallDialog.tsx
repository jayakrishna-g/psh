import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CircleCheckIcon, LoaderIcon, PackageIcon, PlugIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/ui/dialog';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/ui/form-field';
import { Input } from '@/ui/input';
import { ScrollArea } from '@/ui/scroll-area';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/ui/select';
import { DestinationPicker } from './DestinationPicker';
import {
  useInstallMutation,
  type InstallDestination,
  type McpInstallValues,
  type InstallTarget,
} from '@/features/marketplace/hooks/use-install-mutation';

export function InstallDialog({
  target,
  runtimeUrl,
  workspaceId,
  workspaceRoot,
  workspaceLabel,
  onClose,
}: {
  target: InstallTarget | null;
  runtimeUrl: string | null;
  workspaceId: string | null;
  workspaceRoot: string | null;
  workspaceLabel: string | null;
  onClose: () => void;
}) {
  const { t } = useTranslation('marketplace');
  const [destination, setDestination] = useState<InstallDestination>(workspaceRoot ? 'workspace' : 'global');
  const [done, setDone] = useState(false);
  const [mcpValues, setMcpValues] = useState<McpInstallValues>({});
  const install = useInstallMutation({
    runtimeUrl,
    workspaceId,
    workspaceRoot,
    messages: {
      runtimeNotConnected: t('runtime_not_connected'),
      noActiveWorkspace: t('no_active_workspace_available'),
      missingInstallReference: t('skill_no_install_reference'),
      runtimeManagedMcpServer: t('mcp_runtime_enabled_tooltip'),
      mcpConfigurationRequired: t('mcp_configuration_required'),
    },
  });

  useEffect(() => {
    const update = target?.kind === 'skill' ? target.update : undefined;
    const preferred = workspaceRoot ? 'workspace' : 'global';
    // Start on a location whose folder name isn't another skill's.
    const taken = target?.kind === 'skill' ? target.takenScopes ?? [] : [];
    setDestination(update ?? (taken.includes(preferred) ? 'global' : preferred));
    setDone(false);
    setMcpValues(
      target?.kind === 'mcp-server'
        ? Object.fromEntries(
            (target.item.install_recipe?.fields ?? [])
              .filter((field) => field.default != null)
              .map((field) => [field.id, field.default ?? '']),
          )
        : {},
    );
    install.reset();
  }, [target]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!target) return null;

  const item = target.item;
  const updating = target.kind === 'skill' && Boolean(target.update);
  const Icon = target.kind === 'mcp-server' ? PlugIcon : PackageIcon;
  const title = target.kind === 'mcp-server' ? item.display_name : item.display_name;
  const description = item.description ?? '';
  const mcpFields = target.kind === 'mcp-server' ? target.item.install_recipe?.fields ?? [] : [];
  const missingRequiredConfiguration = mcpFields.some(
    (field) => field.required && !(mcpValues[field.id] ?? '').trim(),
  );
  const takenScopes = target.kind === 'skill' ? target.takenScopes ?? [] : [];
  const takenReason = target.kind === 'skill' && target.item.reviewed
    ? t('install_name_taken', { name: target.item.reviewed.install_name })
    : '';
  const disabledReasons = Object.fromEntries(takenScopes.map((scope) => [scope, takenReason]));

  const handleInstall = async () => {
    await install.mutateAsync({ target, destination, mcpValues });
    setDone(true);
  };

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent className="max-h-[85vh] max-w-lg overflow-hidden">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Icon className="size-4 text-muted-foreground" />
            {updating ? t('update_title', { title }) : t('install_title', { title })}
          </DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>

        {done ? (
          <div className="flex flex-col items-center gap-3 py-4">
            <CircleCheckIcon className="size-10 text-success" />
            <p className="text-sm font-medium">{updating ? t('updated_successfully') : t('installed_successfully')}</p>
            <Button size="sm" onClick={onClose}>{t('done')}</Button>
          </div>
        ) : (
          <div className="flex min-h-0 flex-col gap-4">
            <ScrollArea className="max-h-[58vh] pr-3">
              <div className="flex flex-col gap-5">
                {updating ? (
                  <p className="text-sm text-muted-foreground">
                    {target.kind === 'skill' && target.replaceUnowned
                      ? t('replace_unverified_copy')
                      : destination === 'workspace'
                        ? t('update_in_workspace')
                        : t('update_in_global')}
                  </p>
                ) : (
                  <div className="flex flex-col gap-3">
                    <p className="text-xs font-medium text-muted-foreground">{t('install_to')}</p>
                    <DestinationPicker
                      value={destination}
                      onChange={setDestination}
                      workspaceLabel={workspaceLabel}
                      workspacePath={workspaceRoot}
                      disabledReasons={disabledReasons}
                    />
                  </div>
                )}

                {mcpFields.length > 0 ? (
                  <section className="flex flex-col gap-3" aria-labelledby="mcp-install-configuration">
                    <div>
                      <h3 id="mcp-install-configuration" className="text-sm font-medium">
                        {t('mcp_configuration')}
                      </h3>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {t('mcp_configuration_description')}
                      </p>
                    </div>
                    <FieldGroup>
                      {mcpFields.map((field) => {
                        const fieldId = `mcp-install-${field.id}`;
                        const choices = field.choices.length > 0
                          ? field.choices
                          : field.format === 'boolean'
                            ? ['true', 'false']
                            : [];
                        const value = mcpValues[field.id] ?? '';
                        return (
                          <Field key={field.id} data-invalid={field.required && !value.trim()}>
                            <FieldLabel htmlFor={fieldId}>
                              {field.label}{field.required ? ' *' : ''}
                            </FieldLabel>
                            {choices.length > 0 ? (
                              <Select
                                value={value || undefined}
                                onValueChange={(next) => setMcpValues((current) => ({ ...current, [field.id]: next }))}
                              >
                                <SelectTrigger id={fieldId} aria-required={field.required}>
                                  <SelectValue placeholder={field.placeholder || t('select_value')} />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectGroup>
                                    {choices.map((choice) => (
                                      <SelectItem key={choice} value={choice}>{choice}</SelectItem>
                                    ))}
                                  </SelectGroup>
                                </SelectContent>
                              </Select>
                            ) : (
                              <Input
                                id={fieldId}
                                type={field.secret ? 'password' : field.format === 'number' ? 'number' : 'text'}
                                value={value}
                                placeholder={field.placeholder || (field.format === 'filepath' ? t('file_path_placeholder') : undefined)}
                                aria-required={field.required}
                                aria-invalid={field.required && !value.trim()}
                                autoComplete="off"
                                onChange={(event) => setMcpValues((current) => ({ ...current, [field.id]: event.target.value }))}
                              />
                            )}
                            {field.description ? <FieldDescription>{field.description}</FieldDescription> : null}
                          </Field>
                        );
                      })}
                    </FieldGroup>
                  </section>
                ) : null}
              </div>
            </ScrollArea>

            {install.error && (
              <p className="text-xs text-destructive">
                {install.error instanceof Error ? install.error.message : String(install.error)}
              </p>
            )}

            <DialogFooter>
              <Button variant="outline" size="sm" onClick={onClose} disabled={install.isPending}>{t('cancel')}</Button>
              <Button
                size="sm"
                onClick={() => void handleInstall()}
                disabled={
                  install.isPending
                  || missingRequiredConfiguration
                  || (destination === 'workspace' && !workspaceRoot)
                  || (!updating && takenScopes.includes(destination))
                }
              >
                {install.isPending && <LoaderIcon size="1em" data-icon="inline-start" className="animate-spin" />}
                {updating ? t('update') : t('install')}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
