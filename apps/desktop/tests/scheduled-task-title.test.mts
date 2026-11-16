import assert from 'node:assert/strict';
import test from 'node:test';

import { deriveTitle } from '../src/renderer/src/features/scheduled-tasks/lib/derive-title.ts';

test('a short prompt is the title, with a capital', () => {
  assert.equal(deriveTitle('check the build'), 'Check the build');
});

test('an already-capitalised prompt is left alone', () => {
  assert.equal(deriveTitle('Summarize my open MRs'), 'Summarize my open MRs');
});

test('a lowercase acronym or product name keeps its case', () => {
  // Only a leading lowercase letter is raised, and only the first one.
  assert.equal(deriveTitle('iOS build check'), 'iOS build check');
});

test('a title is never cut through the middle of a word', () => {
  // This is the real bug: the old slice(0, 60) produced
  // "Summarize my open MRs from last week and check if any MRs ha".
  const prompt =
    'Summarize my open MRs from last week and check if any MRs have gone stale';
  const title = deriveTitle(prompt);
  assert.ok(!title.includes('MRs ha…'), `cut mid-word: ${title}`);
  assert.ok(title.endsWith('…'), 'a shortened title should say so');
  const words = title.replace('…', '').trim().split(' ');
  assert.ok(prompt.split(' ').includes(words.at(-1)!), 'last word must be whole');
});

test('a title does not end on a word that needs a next clause', () => {
  // "can you check flights from san diego to seattle and flag if" was a real
  // task name — it reads as a sentence someone forgot to finish.
  const title = deriveTitle(
    'can you check flights from san diego to seattle and flag if anything is under 200 dollars',
  );
  assert.ok(!/\b(and|if|to|for|the|with)…$/.test(title), `dangling: ${title}`);
  assert.ok(title.startsWith('Can you check flights'));
});

test('a sentence that ends inside the budget becomes the title', () => {
  assert.equal(
    deriveTitle('Check the nightly build. Then post the results to the channel.'),
    'Check the nightly build',
  );
});

test('a very short opening sentence is not preferred over real content', () => {
  // "Hi." is a worse title than the clause that follows it.
  const title = deriveTitle(
    'Hi. Please review every merge request that is waiting on me and summarise them',
  );
  assert.ok(title.length > 16, `too short to be useful: ${title}`);
});

test('only the first line is used', () => {
  // Prompts routinely open with the ask and then spend ten lines on format.
  assert.equal(
    deriveTitle('Post the daily digest\n\nInclude:\n- open MRs\n- failing pipelines'),
    'Post the daily digest',
  );
});

test('leading markdown markers are not part of the name', () => {
  assert.equal(deriveTitle('- check the build'), 'Check the build');
  assert.equal(deriveTitle('## Daily report'), 'Daily report');
});

test('whitespace is collapsed, not preserved', () => {
  assert.equal(deriveTitle('  check    the   build  '), 'Check the build');
});

test('an empty or whitespace-only prompt yields nothing to fall back on', () => {
  assert.equal(deriveTitle(''), '');
  assert.equal(deriveTitle('   \n\n  '), '');
});

test('a single unbroken run of characters still gets cut', () => {
  // No spaces to break on: the budget wins rather than the title running on.
  const title = deriveTitle('x'.repeat(200));
  assert.ok(title.length <= 61, `unbounded: ${title.length}`);
});

test('the result stays within the budget', () => {
  const long =
    'Review the deployment pipeline configuration and report anything that looks misconfigured or out of date';
  assert.ok(deriveTitle(long).length <= 61, deriveTitle(long));
});
