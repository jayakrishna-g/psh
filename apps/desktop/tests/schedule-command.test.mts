import assert from 'node:assert/strict';
import test from 'node:test';
import * as commands from '../src/renderer/src/features/chat/composer/commands.ts';
import { filterSlashSuggestions } from '../src/renderer/src/features/chat/composer/triggers.ts';

test('/schedule is discoverable and opens the form instead of changing preferences', () => {
  assert.equal(typeof commands.createScheduleCommand, 'function');
  let opened = 0;
  const command = commands.createScheduleCommand(() => {
    opened += 1;
  });
  const matches = filterSlashSuggestions(
    { commands: [...commands.BUILT_IN_COMMANDS, command], skills: [] },
    'schedule',
  );
  assert.equal(matches.length, 1);
  matches[0].command!.apply({
    updatePreferences: () => assert.fail('must not change preferences'),
  });
  assert.equal(opened, 1);
});

test('/schedule does not shadow the mode commands', () => {
  // The picker matches on a prefix, and `/s` is a plausible thing to type on
  // the way to something else. Scheduling from a typo would be expensive.
  const all = [
    ...commands.BUILT_IN_COMMANDS,
    commands.createScheduleCommand(() => assert.fail('matched too eagerly')),
  ];
  for (const typed of ['plan', 'edit', 'bypass-permission']) {
    const matches = filterSlashSuggestions({ commands: all, skills: [] }, typed);
    assert.ok(
      matches.every((m) => m.command?.id !== 'chat/schedule'),
      `typing "${typed}" offered /schedule`,
    );
  }
});
