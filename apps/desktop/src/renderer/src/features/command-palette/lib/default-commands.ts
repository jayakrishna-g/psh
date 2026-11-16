/**
 * Default command registrations — navigation + view commands that don't need
 * deep feature context. Feature modules can register more commands from their
 * own hooks (e.g. the chat feature could register "Rename current chat" when
 * a chat is focused).
 *
 * Callers wire their dependencies (navigate, sidebar toggle) into a single
 * `installDefaultCommands` call at app mount; the returned disposer tears
 * them down (used for HMR cleanup).
 */

import { registerCommand } from './command-registry';
import type { useNavigate } from '@tanstack/react-router';
import {
  addTerminalToActivePane,
  getActivePaneId,
  toggleActivePaneTool,
  toggleActiveTerminal,
  toggleActiveToolsPanel,
} from '@/chat-dock/dock-actions';
import type { PaneToolId } from '@/chat-dock/chat-ui-store';
import { formatBinding, PRIMARY_MODIFIER, type ActionId } from '@/features/settings/lib/shortcuts-store';
import { getActiveTerminalController } from '@/features/terminal/lib/terminal-actions';
import { getActiveCodeEditor, runCodeEditorAction } from '@/features/files/lib/editor-actions';
import { saveAllEditorDocuments } from '@/features/files/lib/editor-document';
import { requestCommandPaletteOpen } from './palette-events';
import { FileCode2, Save, Search, Hash, Replace, WrapText, FoldVertical, UnfoldVertical, ListTree, TextCursorInput, Code2, MessageCircleMore } from 'lucide-react';
import { useActiveChatStore } from '@/state/active-chat-store';

type NavigateFn = ReturnType<typeof useNavigate>;

const hasActivePane = () => Boolean(getActivePaneId());

/** The chat side panel's tools, as the Panels menu lists them (terminal has its own group). */
const SIDE_PANEL_TOOLS: Array<{
  id: string;
  label: string;
  keywords?: string;
  tool: PaneToolId;
  shortcutAction?: ActionId;
}> = [
  { id: 'view.toggleFiles', label: 'Toggle File Browser', keywords: 'explorer tree', tool: 'files', shortcutAction: 'files.toggle' },
  { id: 'view.toggleSourceControl', label: 'Toggle Source Control', keywords: 'git diff changes', tool: 'git', shortcutAction: 'git.toggle' },
  { id: 'view.toggleBrowser', label: 'Toggle Web Browser', keywords: 'web page url', tool: 'browser' },
  { id: 'view.togglePlan', label: 'Toggle Plan', tool: 'plan' },
  { id: 'view.toggleArtifacts', label: 'Toggle Artifacts', tool: 'artifacts' },
  { id: 'view.toggleTodos', label: 'Toggle Todos', keywords: 'tasks checklist', tool: 'todo' },
  { id: 'view.toggleMemory', label: 'Toggle Memory', tool: 'memory' },
  { id: 'view.toggleTasks', label: 'Toggle Background Tasks', keywords: 'shells running', tool: 'tasks' },
];

export function installDefaultCommands(deps: {
  navigate: NavigateFn;
  toggleSidebar: () => void;
}): () => void {
  const { navigate, toggleSidebar } = deps;
  const disposers: Array<() => void> = [];
  const activeEditor = () => {
    const active = getActiveCodeEditor();
    return active?.workspaceId === useActiveChatStore.getState().workspaceId ? active : null;
  };

  disposers.push(
    registerCommand({ id: 'file.quickOpen', label: 'File: Quick Open…', description: 'Find workspace files by name or path', group: 'Files', icon: FileCode2, shortcutAction: 'palette.files', run: () => requestCommandPaletteOpen('/') }),
    registerCommand({ id: 'chat.goto', label: 'Chat: Go to Chat…', description: 'Find a chat by title or project', group: 'Navigation', icon: MessageCircleMore, keywords: 'switch recent conversation', shortcutAction: 'chat.switch', run: () => requestCommandPaletteOpen('@') }),
    registerCommand({ id: 'editor.save', label: 'File: Save', group: 'Editor', icon: Save, shortcut: formatBinding({ key: 's', ...PRIMARY_MODIFIER }), when: () => Boolean(activeEditor()?.save), run: () => activeEditor()?.save?.() }),
    registerCommand({ id: 'editor.saveAll', label: 'File: Save All', description: 'Save open documents in this workspace', group: 'Files', icon: Save, when: () => Boolean(useActiveChatStore.getState().workspaceId), run: () => saveAllEditorDocuments(useActiveChatStore.getState().workspaceId ?? undefined) }),
    registerCommand({ id: 'editor.gotoLine', label: 'Go to Line / Column…', description: 'Jump directly with :line:column', group: 'Editor', icon: Hash, when: () => Boolean(activeEditor()), run: () => requestCommandPaletteOpen(':') }),
  );
  for (const [id, label, icon] of [
    ['actions.find', 'Find in File', Search],
    ['editor.action.startFindReplaceAction', 'Replace in File', Replace],
    ['editor.action.toggleWordWrap', 'Toggle Word Wrap', WrapText],
    ['editor.foldAll', 'Fold All', FoldVertical],
    ['editor.unfoldAll', 'Unfold All', UnfoldVertical],
    ['editor.action.quickOutline', 'Go to Symbol in Editor…', ListTree],
    ['editor.action.addSelectionToNextFindMatch', 'Add Next Match to Selection', TextCursorInput],
    ['editor.action.selectHighlights', 'Select All Occurrences', TextCursorInput],
    ['editor.action.commentLine', 'Toggle Line Comment', Code2],
    ['editor.action.blockComment', 'Toggle Block Comment', Code2],
    ['editor.action.copyLinesDownAction', 'Duplicate Line Down', Code2],
    ['editor.action.moveLinesUpAction', 'Move Line Up', Code2],
    ['editor.action.moveLinesDownAction', 'Move Line Down', Code2],
    ['editor.action.indentLines', 'Indent Lines', Code2],
    ['editor.action.outdentLines', 'Outdent Lines', Code2],
  ] as const) {
    disposers.push(registerCommand({
      id: `code.${id}`, label: `Editor: ${label}`, group: 'Editor', icon,
      when: () => Boolean(activeEditor()?.editor.getAction(id)?.isSupported()),
      run: () => runCodeEditorAction(id),
    }));
  }

  disposers.push(
    registerCommand({
      id: 'nav.settings',
      label: 'Go to Settings',
      group: 'Navigation',
      run: () => navigate({ to: '/settings' }),
    }),
    registerCommand({
      id: 'nav.artifacts',
      label: 'Go to Artifacts',
      keywords: 'docs reports slides deck posters dashboards',
      group: 'Navigation',
      run: () => navigate({ to: '/artifacts' }),
    }),
    registerCommand({
      id: 'nav.bots',
      label: 'Go to Bots',
      keywords: 'company assistants agents',
      group: 'Navigation',
      run: () => navigate({ to: '/bots' }),
    }),
    registerCommand({
      id: 'nav.marketplace',
      label: 'Go to Marketplace',
      group: 'Navigation',
      run: () => navigate({ to: '/marketplace' }),
    }),
    registerCommand({
      id: 'nav.developer',
      label: 'Go to Developer',
      group: 'Navigation',
      run: () => navigate({ to: '/developer' }),
    }),
    registerCommand({
      id: 'nav.workspaces',
      label: 'Switch Workspace…',
      keywords: 'change',
      group: 'Navigation',
      run: () => navigate({ to: '/workspace' }),
    }),
    registerCommand({
      id: 'view.toggleSidebar',
      label: 'Toggle Sidebar',
      group: 'View',
      shortcutAction: 'sidebar.toggle',
      run: () => toggleSidebar(),
    }),
    registerCommand({
      id: 'terminal.toggle',
      label: 'Terminal: Toggle',
      keywords: 'shell pty console',
      group: 'Terminal',
      shortcutAction: 'terminal.toggle',
      run: () => toggleActiveTerminal(),
    }),
    registerCommand({
      id: 'view.toggleSidePanel',
      label: 'Toggle Side Panel',
      keywords: 'dock tools panel',
      group: 'View',
      shortcutAction: 'dock.toggle',
      when: hasActivePane,
      run: () => toggleActiveToolsPanel(),
    }),
    ...SIDE_PANEL_TOOLS.map(({ id, label, keywords, tool, shortcutAction }) => registerCommand({
      id,
      label,
      keywords,
      group: 'View',
      shortcutAction,
      when: () => hasActivePane(),
      run: () => toggleActivePaneTool(tool),
    })),
    registerCommand({
      id: 'terminal.new',
      label: 'Terminal: New',
      keywords: 'shell pty console create',
      group: 'Terminal',
      run: () => addTerminalToActivePane(),
    }),
    registerCommand({
      id: 'terminal.clear',
      label: 'Terminal: Clear',
      group: 'Terminal',
      run: () => getActiveTerminalController()?.clear(),
    }),
    registerCommand({
      id: 'terminal.find',
      label: 'Terminal: Find',
      group: 'Terminal',
      run: () => getActiveTerminalController()?.find(),
    }),
    registerCommand({
      id: 'terminal.copy',
      label: 'Terminal: Copy Selection',
      group: 'Terminal',
      run: () => getActiveTerminalController()?.copy(),
    }),
    registerCommand({
      id: 'terminal.paste',
      label: 'Terminal: Paste',
      group: 'Terminal',
      run: () => getActiveTerminalController()?.paste(),
    }),
    registerCommand({
      id: 'terminal.selectAll',
      label: 'Terminal: Select All',
      group: 'Terminal',
      run: () => getActiveTerminalController()?.selectAll(),
    }),
    registerCommand({
      id: 'terminal.restart',
      label: 'Terminal: Restart',
      group: 'Terminal',
      run: () => getActiveTerminalController()?.restart(),
    }),
    registerCommand({
      id: 'terminal.kill',
      label: 'Terminal: Kill',
      group: 'Terminal',
      run: () => getActiveTerminalController()?.kill(),
    }),
    registerCommand({
      id: 'help.reload',
      label: 'Reload Window',
      group: 'Help',
      run: () => window.location.reload(),
    }),
  );

  return () => {
    for (const d of disposers) d();
  };
}
