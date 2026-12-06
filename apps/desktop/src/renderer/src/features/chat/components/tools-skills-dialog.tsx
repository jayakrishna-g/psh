import React, { useCallback, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from '@tanstack/react-router';
import { PlusIcon, SlidersHorizontalIcon } from 'lucide-react';
import { Button } from '@/ui/button';
import { Checkbox } from '@/ui/checkbox';
import { Alert, AlertDescription } from '@/ui/alert';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/ui/tabs';
import { cn } from '@/lib/utils';
import type {
  SkillInfo,
} from 'cairnly-runtime-bindings/types';
import { reportIssue } from '@/features/issues/issue-store';
import { useActiveSpace } from '@/providers/space-provider';
import type { ComposerChat } from '../hooks/use-composer-chat';
import { useScopedMcpServers, type ScopedMcpServer } from '../hooks/use-scoped-mcp-servers';
import { useInstalledSkills } from '../hooks/use-installed-skills';

/** One real MCP server: a per-chat on/off checkbox plus, indented beneath it,
 *  the tools it contributes to this chat (empty for an idle chat or a server
 *  whose tools aren't workspace-pooled, e.g. runtime defaults). */
function McpServerToggleRow({
  server,
  enabled,
  disabled,
  subtitle,
  toolCountLabel,
  tools,
  onToggle,
}: {
  server: ScopedMcpServer;
  enabled: boolean;
  disabled: boolean;
  subtitle: string;
  toolCountLabel: string | null;
  tools: { name: string }[];
  onToggle: (serverKey: string, checked: boolean) => void;
}) {
  return (
    <div className="rounded-lg border border-border/60 bg-muted/20">
      <label className={cn('flex items-center gap-3 px-3 py-2.5 transition-colors', disabled ? 'cursor-default' : 'cursor-pointer hover:bg-hover')}>
        <Checkbox
          checked={enabled}
          disabled={disabled}
          onCheckedChange={(checked) => { if (!disabled) onToggle(server.key, checked === true); }}
        />
        <div className={cn('flex min-w-0 flex-1 flex-col', !enabled && 'opacity-50')}>
          <span className="truncate text-xs font-medium text-foreground">{server.displayName}</span>
          <span className="truncate text-xs text-muted-foreground">{subtitle}</span>
        </div>
        {toolCountLabel ? (
          <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            {toolCountLabel}
          </span>
        ) : null}
      </label>
      {enabled && tools.length > 0 && (
        <div className="flex flex-wrap gap-1 border-t border-border/50 px-3 py-2">
          {tools.map((tool) => (
            <span
              key={tool.name}
              className="max-w-full truncate rounded bg-background px-1.5 py-0.5 text-xs text-muted-foreground"
            >
              {tool.name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** One read-only skill card in the per-scope skills grid. Scope is conveyed by
 *  the enclosing tab, so the card only needs the name + description. */
function SkillCard({
  name,
  description,
}: {
  name: string;
  description?: string | null;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5 rounded-lg bg-muted/30 px-3 py-2">
      <span className="truncate text-xs font-medium text-foreground">{name}</span>
      {description ? (
        <span className="line-clamp-2 text-xs leading-snug text-muted-foreground">{description}</span>
      ) : null}
    </div>
  );
}

/** A small uppercase section heading used inside each scope tab. */
function SectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <p className="mb-2 text-xs uppercase tracking-[0.18em] text-muted-foreground">{children}</p>
  );
}

/** Muted placeholder shown when a scope has no servers / no skills. */
function EmptyScope({ children }: { children: React.ReactNode }) {
  return <p className="px-1 py-1 text-xs text-muted-foreground">{children}</p>;
}

export type ToolsSkillsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  chat: ComposerChat;
  runtimeUrl: string | null;
  /** Per-chat disabled server keys (runtime server_id or config alias). */
  disabledServerIds: string[];
  /** Toggle a server on/off for THIS chat; the shared pool connection stays up. */
  onToggleServer: (serverKey: string, checked: boolean) => void;
};

/**
 * The composer's "Tools & Skills" dialog: MCP servers + skills grouped into
 * Workspace / Global / Default scope tabs, each with a per-chat server toggle
 * and an "Add" shortcut to the marketplace. Kept always-mounted by the composer
 * so the invalid-config toast fires regardless of whether the dialog is open.
 */
export function ToolsSkillsDialog({
  open,
  onOpenChange,
  chat,
  runtimeUrl,
  disabledServerIds,
  onToggleServer,
}: ToolsSkillsDialogProps) {
  const { t } = useTranslation('chat');
  const navigate = useNavigate();
  const { activeSpace } = useActiveSpace();

  // The real MCP servers the agent runs, grouped by scope (runtime/global/
  // workspace) — sourced from the config-pool endpoints, not the marketplace
  // catalog. See use-scoped-mcp-servers.ts.
  const inventory = useScopedMcpServers(
    runtimeUrl,
    chat.workspace_root ?? null,
    chat.workspace_id || undefined,
  );
  const { servers: scopedMcpServers, configError: mcpConfigError, space, connected } = inventory;
  // Shares the composer's query, but reads its presentation rather than its
  // verified slash-command choices. Saved inventory remains useful offline.
  const skills = useInstalledSkills(runtimeUrl, chat.workspace_id || undefined);
  const installedSkills = skills.presentationData ?? [];
  const verified = inventory.canUseServers && skills.canUseSkills;
  const isRefreshing = inventory.isRefreshing || skills.isFetching;
  const canRefresh = inventory.canRefresh && skills.canRefresh;
  const canAdd = connected && space?.id === activeSpace.id;
  const cacheMessage = !space ? t('tools_space_unavailable')
    : !connected ? t('tools_inventory_offline', { name: space.name })
      : inventory.error || skills.error ? t('tools_inventory_failed', { name: space.name })
        : !verified ? t('tools_inventory_verifying', { name: space.name }) : null;

  // An unparseable mcp.json shouldn't fail silently — pop a toast telling the
  // user which config file to fix. Deduped per scope so it doesn't spam across
  // chats/re-renders; clears automatically once the file parses again.
  useEffect(() => {
    if (!mcpConfigError || space?.id !== activeSpace.id) return;
    const path = t(
      mcpConfigError.scope === 'global' ? 'mcp_scope_global' : 'mcp_scope_workspace',
    );
    void reportIssue({
      dedupeKey: `mcp-config-invalid:${space.id}:${mcpConfigError.scope}:${mcpConfigError.scope === 'workspace' ? chat.workspace_id : ''}`,
      source: 'runtime',
      severity: 'warning',
      title: t('mcp_config_invalid_title'),
      message: t('mcp_config_invalid_message', { path }),
      details: { reason: mcpConfigError.message, scope: mcpConfigError.scope },
      presentation: { surface: 'toast' },
    });
  }, [activeSpace.id, chat.workspace_id, mcpConfigError, space?.id, t]);

  const disabledServerIdSet = useMemo(() => new Set(disabledServerIds), [disabledServerIds]);
  const isServerEnabled = useCallback(
    (serverKey: string) => !disabledServerIdSet.has(serverKey),
    [disabledServerIdSet],
  );


  // Real config-pool servers grouped by scope. A shadowed global server (its
  // alias also configured in the workspace) is dropped — the workspace one
  // wins and is shown under Workspace, matching the agent build.
  const mcpServerGroups = useMemo(() => {
    const visible = scopedMcpServers.filter((s) => !s.shadowed);
    const byScope = (scope: ScopedMcpServer['scope']) =>
      visible
        .filter((s) => s.scope === scope)
        .sort((a, b) => a.displayName.localeCompare(b.displayName));
    return {
      runtime: byScope('runtime'),
      global: byScope('global'),
      workspace: byScope('workspace'),
    };
  }, [scopedMcpServers]);

  const localTools = chat.local_tools ?? [];
  // Tools resolved for THIS chat, grouped under their server alias so each
  // server row can show what it contributes (already per-chat-disable-aware
  // via the runtime). Builtin-alias tools are shown separately.
  const toolsByAlias = useMemo(() => {
    const map = new Map<string, typeof localTools>();
    for (const tool of localTools) {
      const list = map.get(tool.alias) ?? [];
      list.push(tool);
      map.set(tool.alias, list);
    }
    return map;
  }, [localTools]);

  // Skills split by scope for the tabbed dialog. Runtime-bundled skills use
  // the explicit default scope and appear with built-in tools and servers.
  // Unknown is retained here as a compatibility fallback for older runtimes.
  const builtinTools = toolsByAlias.get('builtin') ?? [];
  const workspaceSkills = useMemo(
    () => installedSkills.filter((s) => s.scope === 'workspace'),
    [installedSkills],
  );
  const globalSkills = useMemo(
    () => installedSkills.filter((s) => s.scope === 'global'),
    [installedSkills],
  );
  const defaultSkills = useMemo(
    () => installedSkills.filter((s) => s.scope === 'default' || s.scope === 'unknown'),
    [installedSkills],
  );

  // Open on the first non-empty scope so a fresh chat doesn't land on a blank
  // tab (data is already cached — the hooks run when the composer mounts).
  const scopeTabHasContent = {
    workspace: mcpServerGroups.workspace.length + workspaceSkills.length > 0,
    default:
      mcpServerGroups.runtime.length +
        builtinTools.length +
        defaultSkills.length >
      0,
    global: mcpServerGroups.global.length + globalSkills.length > 0,
  };
  const defaultScopeTab = scopeTabHasContent.workspace
    ? 'workspace'
    : scopeTabHasContent.global
      ? 'global'
      : scopeTabHasContent.default
        ? 'default'
        : 'workspace';

  // Shared renderers so each scope tab stays a one-liner.
  const renderServerCards = (servers: ScopedMcpServer[], subtitle: string) =>
    servers.map((server) => {
      const tools = toolsByAlias.get(server.key) ?? [];
      return (
        <McpServerToggleRow
          key={`${server.scope}:${server.key}`}
          server={server}
          enabled={isServerEnabled(server.key)}
          disabled={!verified}
          subtitle={subtitle}
          toolCountLabel={
            tools.length > 0 ? t('mcp_server_tool_count', { count: tools.length }) : null
          }
          tools={tools}
          onToggle={(key, checked) => {
            if (inventory.canUse() && skills.canUse()) onToggleServer(key, checked);
          }}
        />
      );
    });

  const renderSkillGrid = (skills: SkillInfo[]) => (
    <div className="grid grid-cols-2 gap-1.5">
      {[...skills]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((skill) => (
          <SkillCard
            key={`${skill.scope}-${skill.name}`}
            name={skill.name}
            description={skill.description}
          />
        ))}
    </div>
  );

  const renderScopeTab = (
    servers: ScopedMcpServer[],
    subtitle: string,
    description: string,
    skills: SkillInfo[],
    extra?: React.ReactNode,
  ) => (
    <div className="flex flex-col gap-5">
      <p className="rounded-md bg-muted/40 px-3 py-2 text-xs leading-snug text-muted-foreground">
        {description}
      </p>
      <div>
        <SectionLabel>{t('section_servers_count', { count: servers.length })}</SectionLabel>
        {servers.length > 0 ? (
          <div className="flex flex-col gap-1.5">{renderServerCards(servers, subtitle)}</div>
        ) : (
          <EmptyScope>{t('no_servers_in_scope')}</EmptyScope>
        )}
      </div>
      {extra}
      <div>
        <SectionLabel>{t('section_skills_count', { count: skills.length })}</SectionLabel>
        {skills.length > 0 ? (
          renderSkillGrid(skills)
        ) : (
          <EmptyScope>{t('no_skills_in_scope')}</EmptyScope>
        )}
      </div>
    </div>
  );

  // The "Default" scope also surfaces the runtime's built-in MCP servers and
  // built-in tools (neither is per-chat toggleable — they're always on).
  const defaultExtra = (
    <>
      {builtinTools.length > 0 && (
        <div>
          <SectionLabel>{t('built_in_tools_count', { count: builtinTools.length })}</SectionLabel>
          <div className="flex flex-wrap gap-1">
            {builtinTools.map((tool) => (
              <span
                key={tool.name}
                className="max-w-full truncate rounded bg-muted/50 px-1.5 py-0.5 text-xs text-muted-foreground"
              >
                {tool.name}
              </span>
            ))}
          </div>
        </div>
      )}
    </>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-xl flex-col rounded-lg transition-none">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-sm">
            <SlidersHorizontalIcon className="h-4 w-4" />
            {t('tools_skills')}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {t('tools_skills_description')}
          </DialogDescription>
        </DialogHeader>

        {cacheMessage && (
          <Alert>
            <AlertDescription>{cacheMessage}</AlertDescription>
            {connected && <Button variant="outline" size="sm" className="col-start-2 mt-2 w-fit"
              disabled={!canRefresh || isRefreshing}
              onClick={() => { void inventory.refresh(); void skills.refresh(); }}>
              {t(isRefreshing ? 'tools_inventory_refreshing' : 'tools_inventory_refresh')}
            </Button>}
          </Alert>
        )}

        {/* Scope tabs: each lists the servers + skills that belong to that
            scope. "Add" jumps to the marketplace to install more. */}
        <Tabs defaultValue={defaultScopeTab} className="mt-1 flex min-h-0 flex-col">
          <div className="flex items-center justify-between gap-2">
            <TabsList>
              <TabsTrigger value="workspace">{t('tools_tab_workspace')}</TabsTrigger>
              <TabsTrigger value="global">{t('tools_tab_global')}</TabsTrigger>
              <TabsTrigger value="default">{t('tools_tab_default')}</TabsTrigger>
            </TabsList>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canAdd}
              onClick={() => {
                if (!canAdd) return;
                onOpenChange(false);
                void navigate({ to: '/marketplace' });
              }}
              className="shrink-0 gap-1"
            >
              <PlusIcon className="h-3.5 w-3.5" />
              {t('tools_add_button')}
            </Button>
          </div>

          {/* Fixed height so switching tabs doesn't resize the dialog:
              sparse tabs get trailing whitespace, dense tabs scroll. */}
          <div className="mt-3 h-[min(70vh,34rem)] min-h-0 overflow-y-auto pr-1">
            <TabsContent value="workspace" className="mt-0">
              {renderScopeTab(
                mcpServerGroups.workspace,
                t('mcp_scope_workspace'),
                t('tools_tab_workspace_desc'),
                workspaceSkills,
              )}
            </TabsContent>
            <TabsContent value="global" className="mt-0">
              {renderScopeTab(
                mcpServerGroups.global,
                t('mcp_scope_global'),
                t('tools_tab_global_desc'),
                globalSkills,
              )}
            </TabsContent>
            <TabsContent value="default" className="mt-0">
              {renderScopeTab(
                mcpServerGroups.runtime,
                t('mcp_scope_runtime'),
                t('tools_tab_default_desc'),
                defaultSkills,
                defaultExtra,
              )}
            </TabsContent>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
