import assert from 'node:assert/strict';
import test from 'node:test';
import * as commands from '../src/renderer/src/features/chat/composer/commands.ts';
import { filterSlashSuggestions } from '../src/renderer/src/features/chat/composer/triggers.ts';

test('compact is discoverable and runs compaction instead of changing preferences', () => {
  assert.equal(typeof commands.createCompactCommand, 'function');
  let compacted = 0;
  const command = commands.createCompactCommand(() => { compacted += 1; });
  const matches = filterSlashSuggestions({ commands: [...commands.BUILT_IN_COMMANDS, command], skills: [] }, 'compact');
  assert.equal(matches.length, 1);
  matches[0].command!.apply({ updatePreferences: () => assert.fail('must not change preferences') });
  assert.equal(compacted, 1);
});
