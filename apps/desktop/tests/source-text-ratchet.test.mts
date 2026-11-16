/**
 * Tests that read a product source file as text and match patterns in it
 * (class names, markup, the order of calls) pass while the code is dead and
 * fail on a harmless rename. This ratchet keeps their number from growing:
 * every desktop test file's count of assertions on source text must equal its
 * entry in source-text-ratchet.json.
 *
 * Adding one fails here. Test the behaviour instead: render the component,
 * call the function, drive the IPC handler. Removing or rewriting one also
 * fails, with the number to write into the baseline, so it only goes down.
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const testsDir = dirname(fileURLToPath(import.meta.url));
const baselinePath = join(testsDir, 'source-text-ratchet.json');

// A string naming product code, as opposed to a fixture, locale or JSON file.
const CODE_PATH = /\.(?:tsx?|mts|cts|jsx?|mjs|cjs|css|py|sh|ps1|cmd|html)$/;
const ASSERTIONS = new Set(['match', 'doesNotMatch', 'ok', 'equal', 'strictEqual', 'notEqual',
  'notStrictEqual', 'deepEqual', 'deepStrictEqual']);

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

function some(node: ts.Node, predicate: (node: ts.Node) => boolean): boolean {
  let found = false;
  walk(node, (child) => { if (!found && predicate(child)) found = true; });
  return found;
}

const namesCode = (node: ts.Node) => some(node, (child) =>
  (ts.isStringLiteralLike(child) || ts.isTemplateHead(child) || ts.isTemplateMiddle(child) || ts.isTemplateTail(child))
  && CODE_PATH.test(child.text));

function calleeName(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

/** How many assertions in this test file are made on product source text. */
export function sourceAssertions(text: string, fileName = 'file.test.mts'): number {
  const kind = /\.c?js$|\.cjs$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);

  // Helpers, and which of them read files (directly or through another helper).
  const helpers = new Map<string, ts.Node>();
  walk(sf, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) helpers.set(node.name.text, node.body);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      helpers.set(node.name.text, node.initializer.body);
    }
  });
  const readers = new Set<string>();
  const callsReader = (node: ts.Node) => some(node, (child) => ts.isCallExpression(child)
    && /^readFile(Sync)?$/.test(calleeName(child) ?? '') || (ts.isCallExpression(child) && readers.has(calleeName(child) ?? '')));
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, body] of helpers) {
      if (!readers.has(name) && callsReader(body)) { readers.add(name); changed = true; }
    }
  }

  // A call that reads a code file: readFile with a code path, or a reading
  // helper given one (or whose own body names one, like a source-tree walker).
  const readsCode = (node: ts.Node) => some(node, (child) => {
    if (!ts.isCallExpression(child)) return false;
    const name = calleeName(child) ?? '';
    if (/^readFile(Sync)?$/.test(name)) return child.arguments.some(namesCode);
    if (readers.has(name)) return child.arguments.some(namesCode) || namesCode(helpers.get(name)!);
    return false;
  });

  // Variables holding source text, or anything computed from it, tracked per
  // declaration: two tests may each have a `page`, only one of them read from disk.
  const isScope = (node: ts.Node) => ts.isSourceFile(node) || ts.isBlock(node) || ts.isFunctionLike(node)
    || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isCatchClause(node);
  const scopeOf = (node: ts.Node) => {
    let parent = node.parent;
    while (parent && !isScope(parent)) parent = parent.parent;
    return parent ?? sf;
  };
  const declared = new Map<ts.Node, Set<string>>();
  const declare = (scope: ts.Node, name: string) => {
    if (!declared.has(scope)) declared.set(scope, new Set());
    declared.get(scope)!.add(name);
  };
  walk(sf, (node) => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && node.name) {
      walk(node.name, (child) => { if (ts.isIdentifier(child)) declare(scopeOf(node), child.text); });
    }
  });
  const scopeIds = new Map<ts.Node, number>();
  const keyOf = (identifier: ts.Identifier) => {
    for (let node: ts.Node | undefined = identifier.parent; node; node = node.parent) {
      if (isScope(node) && declared.get(node)?.has(identifier.text)) {
        if (!scopeIds.has(node)) scopeIds.set(node, scopeIds.size);
        return `${scopeIds.get(node)}:${identifier.text}`;
      }
    }
    return `global:${identifier.text}`;
  };
  const isReference = (node: ts.Node): node is ts.Identifier => ts.isIdentifier(node)
    && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
    && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node);
  const derived = new Set<string>();
  const usesDerived = (node: ts.Node) => some(node, (child) => isReference(child) && derived.has(keyOf(child)));
  for (let changed = true; changed;) {
    changed = false;
    walk(sf, (node) => {
      if (!ts.isVariableDeclaration(node) || !node.initializer) return;
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) return;
      const keys: string[] = [];
      walk(node.name, (child) => { if (ts.isIdentifier(child)) keys.push(keyOf(child)); });
      if (keys.every((key) => derived.has(key))) return;
      if (readsCode(node.initializer) || usesDerived(node.initializer)) {
        for (const key of keys) derived.add(key);
        changed = true;
      }
    });
  }

  let count = 0;
  walk(sf, (node) => {
    if (!ts.isCallExpression(node) || node.arguments.length === 0) return;
    const callee = node.expression;
    const isAssert = (ts.isIdentifier(callee) && callee.text === 'assert')
      || (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
        && callee.expression.text === 'assert' && ASSERTIONS.has(callee.name.text));
    if (!isAssert) return;
    const subject = node.arguments[0];
    if (readsCode(subject) || usesDerived(subject)) count += 1;
  });
  return count;
}

function desktopTestFiles(): string[] {
  return readdirSync(testsDir).filter((name) => /\.test\.(?:cjs|mts)$/.test(name)).sort();
}

test('the counter sees assertions on source text and nothing else', () => {
  const grep = `
    const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
    test('x', () => {
      const page = source('../src/renderer/src/Page.tsx');
      const header = page.slice(page.indexOf('<header'));
      assert.match(page, /className="flex"/);
      assert.ok(header.includes('Title'));
      assert.ok(page.indexOf('a(') < page.indexOf('b('));
    });`;
  assert.equal(sourceAssertions(grep), 3);

  const behaviour = `
    const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
    const locale = (name) => JSON.parse(source(\`../locales/\${name}/errors.json\`));
    test('y', () => {
      const html = renderToStaticMarkup(createElement(Page));
      assert.match(html, /Title/);
      assert.equal(locale('en').greeting, 'Hello');
    });`;
  assert.equal(sourceAssertions(behaviour), 0);
});

test('assertions on source text never grow', () => {
  const baseline: Record<string, number> = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const self = 'source-text-ratchet.test.mts';
  const grew: string[] = [];
  const shrank: string[] = [];
  for (const name of desktopTestFiles().filter((file) => file !== self)) {
    const count = sourceAssertions(readFileSync(join(testsDir, name), 'utf8'), name);
    const allowed = baseline[name] ?? 0;
    if (count > allowed) grew.push(`${name}: ${count} (allowed ${allowed})`);
    if (count < allowed) shrank.push(`"${name}": ${count}`);
  }
  for (const name of Object.keys(baseline)) {
    if (!desktopTestFiles().includes(name)) shrank.push(`"${name}": remove the entry`);
  }
  assert.deepEqual(grew, [], 'Assertions on source text were added. Test what the code does instead '
    + '(render it, call it, drive the handler); see the comment at the top of this file.');
  assert.deepEqual(shrank, [], `Fewer assertions on source text than ${baselinePath} allows: `
    + 'lower these entries so the count cannot creep back.');
});
