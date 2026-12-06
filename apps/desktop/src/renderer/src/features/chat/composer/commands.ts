/**
 * Built-in slash commands for the composer. These are surfaced in the same
 * `/`-trigger picker as installed skills, in a separate "Commands" section
 * above the skills.
 *
 * Commands run side effects (mode switches, etc.) instead of being inserted
 * as text. Selecting `/plan` removes the `/plan` text from the editor and
 * calls `apply({ updatePreferences })` — the caret stays where the trigger
 * was, the user keeps typing, and presses Enter to submit (now in the new
 * mode).
 *
 * Adding a new command is one entry in `BUILT_IN_COMMANDS`. The slash
 * picker rendering and dispatch logic in `TriggerPickerPlugin.tsx` walk
 * this list without further wiring.
 */

import type { ComposerPreferences } from 'cairnly-runtime-bindings/types';

export type SlashCommandCtx = {
  updatePreferences: (patch: Partial<ComposerPreferences>) => void;
};

export type SlashCommand = {
  /** Stable id, e.g. `mode/plan`. Used for keying in React. */
  id: string;
  /** Name shown in the picker row (without the leading `/`). */
  name: string;
  /** Secondary text in the picker row. */
  description: string;
  /** Side effect to run when the user selects this command. */
  apply: (ctx: SlashCommandCtx) => void;
  /**
   * When set, selecting this command puts this literal back in the editor
   * instead of removing the trigger and running `apply`.
   *
   * For a command that takes an argument. `/goal` with nothing after it is a
   * status check, so a picker that stripped the text would make the condition
   * form unreachable from the menu; leaving `/goal ` behind lets the user
   * carry on typing and submit as usual.
   */
  insertText?: string;
};

const GOAL_COMMAND: SlashCommand = {
  id: 'chat/goal',
  name: 'goal',
  description: 'Keep working until a condition is met',
  insertText: '/goal ',
  apply: () => {},
};

/**
 * `/goal` in the picker, so the command is discoverable rather than something
 * you have to already know about. Selecting it leaves `/goal ` in the editor;
 * the composer's submit path parses the rest.
 *
 * Already in `BUILT_IN_COMMANDS`, so every composer offers it; a new chat's
 * goal attaches to the chat its first message creates.
 */
export function createGoalCommand(): SlashCommand {
  return GOAL_COMMAND;
}

export const BUILT_IN_COMMANDS: readonly SlashCommand[] = [
  {
    id: 'mode/edit',
    name: 'edit',
    description: 'Ask permission for edits',
    apply: ({ updatePreferences }) => updatePreferences({ mode: 'edit' }),
  },
  {
    id: 'mode/plan',
    name: 'plan',
    description: 'Switch to plan mode',
    apply: ({ updatePreferences }) => updatePreferences({ mode: 'plan' }),
  },
  {
    id: 'mode/dangerous-edit',
    name: 'bypass-permission',
    description: 'Bypass permission for edits',
    apply: ({ updatePreferences }) =>
      updatePreferences({ mode: 'dangerous-edit' }),
  },
  // Offered everywhere, including a chat that has not been sent yet: there
  // `/goal <condition>` submits the condition as the first message and the
  // goal attaches to the chat that creates. A command you can only find after
  // sending an unrelated message is a command nobody finds.
  GOAL_COMMAND,
];

/** Only existing chat composers provide this action. */
export function createCompactCommand(compact: () => void): SlashCommand {
  return {
    id: 'chat/compact',
    name: 'compact',
    description: 'Summarize conversation context',
    apply: () => compact(),
  };
}

/**
 * Turn what this chat just did into a scheduled task.
 *
 * The picker fires `apply` the moment the command is chosen, while the user is
 * still typing, so there is no "rest of the line" to read as the instructions.
 * The useful seed is the conversation instead: you asked for something once,
 * it worked, and now you want it every morning. Needs a workspace to schedule
 * into, so the composer only offers it where there is one.
 */
export function createScheduleCommand(schedule: () => void): SlashCommand {
  return {
    id: 'chat/schedule',
    name: 'schedule',
    description: 'Run this on a schedule',
    apply: () => schedule(),
  };
}
