import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';

const root = new URL('../src/renderer/src/', import.meta.url).pathname;

function* rendererFiles(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* rendererFiles(path);
    else if (/\.(tsx?|css)$/.test(name)) yield path;
  }
}

test('no component paints its own neutral hover or on-state again', () => {
  // Filled controls (primary, destructive, secondary buttons, badges, status
  // pills) keep their own hover; everything else uses bg-hover, bg-pressed and
  // state-selected, so a change to the look happens in globals.css alone.
  const adHoc = [
    /(?<!enabled:)(?<![\w-])(?:group-hover\/[a-z-]+|hover):bg-(?:accent|muted|sidebar-accent)(?:\/\d+)?(?![\w/-])/,
    /(?<![\w-])hover:bg-(?:white\/10|sidebar-foreground\/10|background\/70|foreground\/5)(?![\w/-])/,
    /data-(?:\[(?:state=on|state=active|active=true|selected=true)\]|pressed|active|selected):bg-(?:accent|sidebar-accent|background|primary|foreground)(?![\w/-])/,
    /menu-highlight/,
  ];
  const offenders: string[] = [];
  for (const path of rendererFiles(root)) {
    const text = readFileSync(path, 'utf8');
    for (const pattern of adHoc) {
      const match = pattern.exec(text);
      if (match) offenders.push(`${relative(root, path)}: ${match[0]}`);
    }
  }
  assert.deepEqual(offenders, [], 'use bg-hover, bg-pressed or state-selected instead');
});
