import assert from 'node:assert/strict';
import test from 'node:test';
import {
	BUILT_IN_COMMANDS,
	createCompactCommand,
	createGoalCommand,
} from '../src/renderer/src/features/chat/composer/commands.ts';
import { parseGoalCommand } from '../src/renderer/src/features/chat/composer/goal-command.ts';

test('/goal is offered in the slash picker', () => {
	// Without this the command exists but is undiscoverable: typing `/` lists
	// the commands, and a user who has not read the docs never learns it is
	// there. Claude Code lists `/goal` in its own command menu.
	const goal = createGoalCommand();

	assert.equal(goal.name, 'goal');
	assert.ok(goal.description.length > 0);
	assert.equal(goal.id, 'chat/goal');
});

test('selecting /goal leaves the command in the editor to be completed', () => {
	// The picker removes the `/foo` text for an immediate command. `/goal` takes
	// a condition, so stripping it would make the condition form unreachable
	// from the menu — selecting it has to leave something to type after.
	const goal = createGoalCommand();

	assert.equal(goal.insertText, '/goal ');
	// And what it leaves behind has to be something the parser accepts once a
	// condition is typed after it.
	assert.deepEqual(parseGoalCommand(`${goal.insertText}the tests pass`), {
		kind: 'set',
		condition: 'the tests pass',
	});
	// On its own it is the status form, which is also valid.
	assert.deepEqual(parseGoalCommand(goal.insertText.trim()), { kind: 'status' });
});

test('the immediate commands still have no insertText', () => {
	// The branch is additive: every existing command keeps the strip-and-run
	// behaviour, so adding `/goal` cannot change `/plan` or `/compact`.
	for (const command of BUILT_IN_COMMANDS.filter((c) => c.name !== 'goal')) {
		assert.equal(command.insertText, undefined, command.name);
	}
	assert.equal(createCompactCommand(() => {}).insertText, undefined);
});

test('/goal is offered even before the chat has been sent', () => {
	// This is what the screenshot showed missing: on a new chat the composer
	// registers only BUILT_IN_COMMANDS, so a goal command that lived outside
	// that list was invisible exactly where someone would first look for it.
	const names = BUILT_IN_COMMANDS.map((c) => c.name);

	assert.ok(names.includes('goal'), `goal missing from: ${names.join(', ')}`);
});

test('a command with insertText does nothing when applied', () => {
	// The picker calls one path or the other, never both; if it ever called
	// apply() on this command, nothing should happen.
	let touched = false;
	createGoalCommand().apply({ updatePreferences: () => { touched = true; } });

	assert.equal(touched, false);
});
