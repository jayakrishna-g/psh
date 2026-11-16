import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const source = (path: string) => readFileSync(new URL(`../src/renderer/src/${path}`, import.meta.url), 'utf8');

test('every full page body starts 24px in, at any width', () => {
  const pages: Array<[string, RegExp]> = [
    ['features/artifact/library/ArtifactsPage.tsx', /max-w-\[1080px\] flex-col gap-10 px-6 pb-16 pt-4"/],
    ['features/marketplace/components/MarketplacePage.tsx', /max-w-\[960px\] flex-col gap-6 px-6 py-6"/],
    ['features/developer/components/DeveloperPage.tsx', /min-h-0 px-6 pt-3"/],
    ['features/settings/components/SettingsPage.tsx', /'mx-auto w-full px-6 pt-6 pb-12'/],
  ];
  for (const [file, pattern] of pages) {
    const text = source(file);
    assert.match(text, pattern, file);
    // No width-dependent gutters: one edge wherever the page opens from.
    assert.doesNotMatch(text, /lg:px-(8|10|12)|sm:px-8 lg:px-12/, file);
  }
});

test('a dialog that clips its own overflow must scroll somewhere inside', () => {
  // `overflow-hidden` replaces the primitive's scroll. Safe only when the dialog's content scrolls itself;
  // otherwise a short window cuts it off (the SSH host authentication dialog did).
  const root = fileURLToPath(new URL('../src/renderer/src/', import.meta.url));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = `${dir}${name}`;
      if (statSync(full).isDirectory()) walk(`${full}/`);
      else if (/\.tsx$/.test(name)) files.push(full);
    }
  };
  walk(root);
  const offenders: string[] = [];
  let dialogs = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    const contents = [...text.matchAll(/<(?:DialogContent|AlertDialogContent)\b[^>]*className=("[^"]*"|\{[^}]*\})/g)];
    if (contents.length === 0) continue;
    dialogs += contents.length;
    const clips = contents.some((match) => /overflow-hidden/.test(match[1]!));
    // CommandList is the palette's own scroll region (ui/command.tsx).
    const scrolls = /overflow-y-auto|overflow-auto|ScrollArea|scroll-fade|<CommandList\b/.test(text);
    if (clips && !scrolls) offenders.push(file.replace(root, ''));
  }
  assert.ok(dialogs >= 20, `scanned ${dialogs} dialogs`);
  assert.deepEqual(offenders, []);
});
