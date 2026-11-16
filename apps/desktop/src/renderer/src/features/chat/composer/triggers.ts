/**
 * Trigger registry for the Lexical composer.
 *
 * Each trigger declares its prefix, the chars that may follow it in a
 * token, suggestion-source/filtering behavior, a node factory for accepted
 * picks, and picker chrome. Adding a new trigger later (e.g. an `@@agent`
 * or `:emoji:`) means appending one more entry here.
 */

import type { LexicalEditor, LexicalNode, RangeSelection, TextNode } from 'lexical';
import type { TriggerFn, MenuTextMatch } from '@lexical/react/LexicalTypeaheadMenuPlugin';
import { $dfs } from '@lexical/utils';
import { Fzf } from 'fzf';

import { $createComposerSkillNode } from './nodes/ComposerSkillNode';
import { $createComposerPathNode, $isComposerPathNode } from './nodes/ComposerPathNode';
import { $createComposerBotNode } from './nodes/ComposerBotNode';
import {
  $createTextNode,
  $getRoot,
  $getSelection,
  $insertNodes,
  $isElementNode,
  $isRangeSelection,
} from 'lexical';
import type { SlashCommand } from './commands';

/**
 * Which kind of slot the row represents — drives both visual sectioning in
 * the picker and dispatch behavior in the SlashTriggerPlugin's
 * `onSelectOption`. Commands run side effects, skills are inserted as
 * chips, file/folder rows insert path chips (or drill in).
 */
export type SuggestionKind = 'command' | 'prompt' | 'skill' | 'folder' | 'file' | 'bot';

export type BotMention = { id: string; name: string; description: string };

export type SuggestionItem = {
  bot?: BotMention;
  /** Stable identity (command id, skill name, file path, …). */
  id: string;
  /** Primary text in the picker row (bold). */
  primary: string;
  /** Optional muted secondary text. */
  secondary?: string;
  /** Optional scope chip ('workspace' / 'global' / …). Skills only. */
  scope?: string;
  /**
   * Row kind. The picker uses this both to draw the section divider
   * (Commands / Skills / Files) and to dispatch the right `onSelect`
   * action. Folder rows additionally support ArrowRight / Tab drill-in.
   */
  kind: SuggestionKind;
  /**
   * For path-search results: positions (within `id`, i.e. the full path) of
   * characters that matched the user's query. Used to render highlights
   * in the picker. Undefined for empty / drill-down modes.
   *
   * For skill / command search results: positions are relative to
   * `primary` directly (no offset arithmetic needed). The renderer
   * detects which axis to use via `kind`.
   */
  matchPositions?: Set<number>;
  /** Skill / command only: highlight positions within `secondary`. */
  secondaryMatchPositions?: Set<number>;
  /**
   * Command-only payload — the `apply` side effect to run when the user
   * picks this row. Stored as a closure so the SlashTriggerPlugin can
   * fire it without a separate registry lookup.
   */
  command?: SlashCommand;
};

export type TriggerKind = 'slash' | 'path';

export type Trigger = {
  kind: TriggerKind;
  prefix: string;
  /** Matches the active token under the caret. Returns null when not in scope. */
  triggerFn: TriggerFn;
  pickerLabel: string;
};

// ---------------------------------------------------------------------------
// /slash  (built-in commands + installed skills, sectioned)
// ---------------------------------------------------------------------------

/**
 * Match `/<lowercase-hyphen-name>` at the caret. Only triggers when the
 * prefix is at start-of-text or preceded by whitespace (so `http://` and
 * URLs don't trip it).
 */
const SLASH_REGEX = /(?:^|(?<=\s))(\/)([a-z0-9-]*)$/;

const slashTriggerFn: TriggerFn = (text) => {
  const match = SLASH_REGEX.exec(text);
  if (!match) return null;
  const matchingString = match[2] ?? '';
  return {
    leadOffset: match.index + (match[0].length - matchingString.length - 1),
    matchingString,
    replaceableString: `/${matchingString}`,
  } satisfies MenuTextMatch;
};

type SlashSkill = {
  name: string;
  description: string;
  scope?: string;
};

export type SlashPrompt = {
  name: string;
  description: string;
  argument_hint?: string;
};

export type SlashFilterInput = {
  commands: readonly SlashCommand[];
  skills: readonly SlashSkill[];
  prompts?: readonly SlashPrompt[];
};

/**
 * Filter the combined commands + skills list for the slash picker.
 *
 * Empty query: commands shown first (in their declared order), then skills
 * alphabetical. Each row tagged with its `kind` so the picker can section
 * them and dispatch the right action on select.
 *
 * Non-empty query: fzf ranks within each section independently, commands
 * still rendered above skills. This keeps muscle-memory predictable —
 * `/p` always shows `/plan` (command) above `plan-skill` (skill).
 */
export function filterSlashSuggestions(
  input: SlashFilterInput,
  query: string,
): readonly SuggestionItem[] {
  const cmdRows = filterCommands(input.commands, query);
  const prompts = input.prompts ?? [];
  const promptNames = new Set(prompts.map(p => p.name));
  const promptRows = filterSkills(prompts.map(p => ({
    name: p.name, description: [p.description, p.argument_hint].filter(Boolean).join(' · '),
  })), query).map(row => ({ ...row, kind: 'prompt' as const }));
  const skillRows = filterSkills(input.skills.filter(s => !promptNames.has(s.name)), query);
  // Hard cap: 8 commands top + up to 50 skills below. Commands list is
  // tiny by design so the cap is academic.
  return [...cmdRows.slice(0, 8), ...promptRows.slice(0, 50), ...skillRows.slice(0, 50)];
}

function filterCommands(
  commands: readonly SlashCommand[],
  query: string,
): readonly SuggestionItem[] {
  if (!query) {
    return commands.map((cmd) => ({
      id: cmd.id,
      primary: cmd.name,
      secondary: cmd.description,
      kind: 'command',
      command: cmd,
    }));
  }
  const items = commands.map((cmd) => ({
    cmd,
    haystack: `${cmd.name}   ${cmd.description}`,
  }));
  const fzf = new Fzf(items, { limit: 8, selector: (it) => it.haystack });
  return fzf.find(query).map(({ item, positions }) => {
    const namePositions = new Set<number>();
    const descPositions = new Set<number>();
    const descOffset = item.cmd.name.length + 3;
    for (const idx of positions) {
      if (idx < item.cmd.name.length) namePositions.add(idx);
      else if (idx >= descOffset) descPositions.add(idx - descOffset);
    }
    return {
      id: item.cmd.id,
      primary: item.cmd.name,
      secondary: item.cmd.description,
      kind: 'command',
      command: item.cmd,
      matchPositions: namePositions,
      secondaryMatchPositions: descPositions,
    };
  });
}

function filterSkills(
  skills: readonly SlashSkill[],
  query: string,
): readonly SuggestionItem[] {
  if (!query) {
    return skills
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 50)
      .map((s) => ({
        id: s.name,
        primary: s.name,
        secondary: s.description,
        kind: 'skill',
        scope: s.scope && s.scope !== 'unknown' ? s.scope : undefined,
      }));
  }
  // Non-empty query: fzf over `name description`. Three spaces join the
  // two so positions sets line up cleanly with the basename + secondary
  // rendering in the picker.
  const items = skills.map((s) => ({
    skill: s,
    haystack: `${s.name}   ${s.description}`,
  }));
  const fzf = new Fzf(items, { limit: 50, selector: (it) => it.haystack });
  return fzf.find(query).map(({ item, positions }) => {
    const namePositions = new Set<number>();
    const descPositions = new Set<number>();
    const descOffset = item.skill.name.length + 3;
    for (const idx of positions) {
      if (idx < item.skill.name.length) namePositions.add(idx);
      else if (idx >= descOffset) descPositions.add(idx - descOffset);
    }
    return {
      id: item.skill.name,
      primary: item.skill.name,
      secondary: item.skill.description,
      kind: 'skill',
      scope:
        item.skill.scope && item.skill.scope !== 'unknown'
          ? item.skill.scope
          : undefined,
      matchPositions: namePositions,
      secondaryMatchPositions: descPositions,
    };
  });
}

/**
 * Insert a skill as a chip (the original `/skill` behavior). Command rows
 * don't go through this — the SlashTriggerPlugin's `onSelectOption`
 * dispatches on `kind` and runs `command.apply(...)` directly.
 */
export function insertSkillChip(
  editor: LexicalEditor,
  item: SuggestionItem,
  matchedTextNode: TextNode | null,
) {
  editor.update(() => {
    if (matchedTextNode) matchedTextNode.remove();
    const node = $createComposerSkillNode(item.id);
    $insertNodes([node]);
    insertSpaceAfter(node);
  });
}

/**
 * Remove the matched `/foo` text so a command can run a side effect
 * without leaving the trigger text behind. Caret stays where the slash
 * was — user keeps typing their actual message.
 *
 * We must explicitly re-anchor the selection after `.remove()`. Without it
 * Lexical leaves selection on the just-removed node and the next keystroke
 * inserts in a degraded state (no paragraph / silently dropped). The
 * skill/path paths sidestep this via `insertSpaceAfter(node)` which calls
 * `space.select(...)`; commands don't insert anything, so we re-select
 * the end of the matched node's former parent ourselves.
 */
export function consumeSlashTriggerText(
  editor: LexicalEditor,
  matchedTextNode: TextNode | null,
) {
  editor.update(() => {
    if (!matchedTextNode) return;
    const parent = matchedTextNode.getParent();
    matchedTextNode.remove();
    if (parent && 'selectEnd' in parent && typeof parent.selectEnd === 'function') {
      (parent as { selectEnd: () => void }).selectEnd();
    }
  });
}

/**
 * Replace the `/foo` the user typed with `text`, leaving the caret after it.
 *
 * For a command that takes an argument: `/goal` on its own does nothing useful,
 * so selecting it puts `/goal ` back in the editor and the user keeps typing
 * the condition. `consumeSlashTriggerText` removes the trigger outright, which
 * is right for a command that acts immediately and wrong for one that needs
 * what comes after it.
 */
export function replaceSlashTriggerText(
  editor: LexicalEditor,
  matchedTextNode: TextNode | null,
  text: string,
) {
  editor.update(() => {
    if (!matchedTextNode) return;
    matchedTextNode.setTextContent(text);
    matchedTextNode.selectEnd();
  });
}

export const SLASH_TRIGGER: Trigger = {
  kind: 'slash',
  prefix: '/',
  triggerFn: slashTriggerFn,
  pickerLabel: 'Commands & Skills',
};

// ---------------------------------------------------------------------------
// @path
// ---------------------------------------------------------------------------

const PATH_REGEX = /(?:^|(?<=\s))(@)([^\s]*)$/;

const pathTriggerFn: TriggerFn = (text) => {
  const match = PATH_REGEX.exec(text);
  if (!match) return null;
  const matchingString = match[2] ?? '';
  return {
    leadOffset: match.index + (match[0].length - matchingString.length - 1),
    matchingString,
    replaceableString: `@${matchingString}`,
  } satisfies MenuTextMatch;
};

type PathSuggestion = {
  path: string;
  basename: string;
  kind: 'file' | 'directory';
  positions?: Set<number>;
};

/**
 * Shape the path-suggestion list (already filtered by `derivePathSuggestions`)
 * into `SuggestionItem`s for the picker.
 */
export function filterPathSuggestions(
  suggestions: readonly PathSuggestion[],
  query: string,
): readonly SuggestionItem[] {
  return suggestions.slice(0, 50).map((s) => {
    const slashIdx = s.path.lastIndexOf('/');
    const dir =
      s.kind === 'file' && slashIdx !== -1 && query
        ? s.path.slice(0, slashIdx)
        : undefined;
    return {
      id: s.path,
      primary: s.basename,
      secondary: dir,
      kind: s.kind === 'directory' ? 'folder' : 'file',
      matchPositions: s.positions,
    };
  });
}

export function insertPathChip(
  editor: LexicalEditor,
  item: SuggestionItem,
  matchedTextNode: TextNode | null,
) {
  editor.update(() => {
    if (matchedTextNode) matchedTextNode.remove();
    // Enter / Tab on a file (or any selection without drill) inserts a
    // chip + trailing space and leaves the caret past the space. The
    // typeahead's `@[^\\s]*` regex can no longer match (caret is on
    // whitespace), so the picker stays closed and Enter cleanly submits.
    const node = $createComposerPathNode(item.id);
    $insertNodes([node]);
    insertSpaceAfter(node);
  });
}

export function filterBotSuggestions(bots: readonly BotMention[], query: string): SuggestionItem[] {
  const needle = query === 'bot' ? '' : query.replace(/^bot:/, '');
  const found = needle ? new Fzf([...bots], { limit: 8, selector: bot => `${bot.name} ${bot.id} ${bot.description}` }).find(needle).map(result => result.item) : bots.slice(0, 8);
  return found.map(bot => ({ id: `bot:${bot.id}`, primary: bot.name, secondary: bot.description, kind: 'bot', bot }));
}

export function insertBotChip(editor: LexicalEditor, item: SuggestionItem, matchedTextNode: TextNode | null) {
  if (!item.bot) return;
  const bot = item.bot;
  editor.update(() => {
    matchedTextNode?.remove();
    const node = $createComposerBotNode(bot.id, bot.name);
    $insertNodes([node]);
    insertSpaceAfter(node);
  });
}

/**
 * Mention workspace files at the caret, as picking them from the `@` menu
 * does, or at the end when the editor has no caret yet. A selection collapses
 * to its end first so a drop never replaces selected text, and files the
 * message already mentions are skipped. Returns how many chips it added.
 */
export function $insertPathChips(paths: readonly string[]): number {
  const mentioned = new Set(
    $dfs().flatMap(({ node }) => ($isComposerPathNode(node) ? [node.getPath()] : [])),
  );
  const fresh = [...new Set(paths)].filter((path) => !mentioned.has(path));
  if (fresh.length === 0) return 0;

  let selection = $getSelection();
  if (!$isRangeSelection(selection)) {
    $getRoot().selectEnd();
    selection = $getSelection();
  }
  if (!$isRangeSelection(selection)) return 0;
  if (!selection.isCollapsed()) {
    const { key, offset, type } = selection.isBackward() ? selection.anchor : selection.focus;
    selection.anchor.set(key, offset, type);
    selection.focus.set(key, offset, type);
  }

  const nodes: LexicalNode[] = [];
  // A typed `@path` always follows whitespace; keep a dropped one apart too.
  const before = $characterBeforeCaret(selection);
  if (before && !/\s/.test(before)) nodes.push($createTextNode(' '));
  for (const path of fresh) nodes.push($createComposerPathNode(path), $createTextNode(' '));
  selection.insertNodes(nodes);
  return fresh.length;
}

function $characterBeforeCaret(selection: RangeSelection): string | undefined {
  const { anchor } = selection;
  const node = anchor.getNode();
  if (anchor.type === 'text') {
    return node.getTextContent().slice(0, anchor.offset).at(-1)
      ?? node.getPreviousSibling()?.getTextContent().at(-1);
  }
  return $isElementNode(node)
    ? node.getChildAtIndex(anchor.offset - 1)?.getTextContent().at(-1)
    : undefined;
}

export const PATH_TRIGGER: Trigger = {
  kind: 'path',
  prefix: '@',
  triggerFn: pathTriggerFn,
  pickerLabel: 'Files',
};

/**
 * Drill into a folder by replacing the matched `@partial` text with
 * literal `@<dir>/` plain text. The typeahead's regex re-matches at the
 * trailing slash and reopens the picker with the children of that dir
 * (handled by `derivePathSuggestions`).
 */
export function drillIntoFolderText(
  editor: LexicalEditor,
  folderPath: string,
  matchedTextNode: TextNode | null,
) {
  editor.update(() => {
    if (matchedTextNode) matchedTextNode.remove();
    const text = $createTextNode(`@${folderPath}/`);
    $insertNodes([text]);
    text.select(text.getTextContentSize(), text.getTextContentSize());
  });
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export const TRIGGERS: readonly Trigger[] = [SLASH_TRIGGER, PATH_TRIGGER];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Append a space text node after `node` and place the caret right after
 * the space. Ensures the typeahead's regex (`(?<=\s)(prefix)...`) cannot
 * re-match the chip we just inserted — caret is on whitespace, picker
 * stays closed, Enter submits the prompt.
 */
function insertSpaceAfter(node: import('lexical').LexicalNode) {
  const space = $createTextNode(' ');
  node.insertAfter(space);
  space.select(1, 1);
}

/** Keep the slash invocation editable; the runtime expands it at submission. */
export function insertPromptToken(editor: LexicalEditor, item: SuggestionItem, matchedTextNode: TextNode | null) {
  editor.update(() => {
    if (matchedTextNode) matchedTextNode.remove();
    const node = $createTextNode(`/${item.id} `);
    $insertNodes([node]);
    node.selectEnd();
  });
}
