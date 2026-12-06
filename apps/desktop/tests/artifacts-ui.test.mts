/**
 * Artifacts in Desktop: chat cards read from the agent's tool calls (creates,
 * and edits to files in the data dir's `artifacts/` folder), the Artifacts
 * side panel is reachable everywhere tools are, comments target the artifact,
 * its copy is translated, and HTML and React only ever run inside the
 * artifact sandbox.
 */

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

import { spawnSync } from 'node:child_process';

import type { ArtifactElementPick } from 'cairnly-runtime-bindings/artifact';
import {
  isArtifactInProgress,
  publishArtifactsInProgress,
} from '../src/renderer/src/features/artifact/artifact-in-progress.ts';
import {
  artifactIntentParam,
  parseArtifactIntent,
  sameArtifactIntent,
} from '../src/renderer/src/features/artifact/artifact-intent.ts';
import {
  ARTIFACT_CATEGORIES,
  ARTIFACT_CATEGORY_ORDER,
  artifactCategory,
  artifactCreationPrompt,
  artifactEditPrompt,
  artifactFileType,
  artifactForkPrompt,
  artifactLook,
  artifactSandboxPage,
  parseArtifactRequest,
} from '../src/renderer/src/features/artifact/artifact-kinds.ts';

import {
  elementAnnotationDraft,
  elementLineRange,
  htmlElementLine,
  markdownSelectionLines,
  pickLineRange,
} from '../src/renderer/src/features/artifact/artifact-annotation.ts';
import { nextVote, withReactions } from '../src/renderer/src/features/artifact/artifact-reactions.ts';
import {
  artifactActivity,
  artifactFileEditPath,
  artifactFilePath,
  parseArtifactToolCall,
} from '../src/renderer/src/features/artifact/artifact-tool-output.ts';
import {
  LIBRARY_SORTS,
  PUBLIC_SORTS,
  sortItems,
} from '../src/renderer/src/features/artifact/library/library-model.ts';

function source(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

function locale(name: 'en' | 'zh-CN'): Record<string, string> {
  return JSON.parse(source(`../../../packages/localization/renderer/${name}/chat.json`));
}

const ARTIFACT = '../src/renderer/src/features/artifact';

function toolCall(name: string, output: unknown, extra: Record<string, unknown> = {}) {
  return {
    kind: 'tool-call',
    item: {
      name,
      state: 'completed',
      output: typeof output === 'string' ? output : JSON.stringify(output),
      ...extra,
    },
  };
}

const created = (output: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  toolCall('create_artifact', { status: 'created', ...output }, extra);
const edit = (name: string, path: string, extra: Record<string, unknown> = {}) =>
  toolCall(name, 'ok', { args: JSON.stringify({ path, new_string: 'x' }), ...extra });

const DIR = '/home/me/.cairnly/artifacts/q3'; // an artifact's folder

test('create_artifact output parses live (compact) and reloaded (json.dumps) JSON alike', () => {
  const live = created({ artifact_id: 'art_0123456789', kind: 'html', title: 'Chart', path: `${DIR}/chart.html` });
  const reloaded = toolCall(
    'create_artifact',
    `{"status": "created", "artifact_id": "art_0123456789", "kind": "html", "title": "Chart", "path": "${DIR}/chart.html"}`,
  );
  const windows = created({ artifact_id: 'art_0123456789', kind: 'html', title: 'Chart', path: 'C:\\Users\\me\\.cairnly\\artifacts\\chart.html' });

  const expected = { artifactId: 'art_0123456789', kind: 'html', title: 'Chart', path: `${DIR}/chart.html` };
  assert.deepEqual(parseArtifactToolCall(live.item), expected);
  assert.deepEqual(parseArtifactToolCall(reloaded.item), expected);
  assert.equal(parseArtifactToolCall(windows.item)?.path, 'C:/Users/me/.cairnly/artifacts/chart.html');
});

test('only completed, successful artifact creates become created cards', () => {
  const ok = { artifact_id: 'art_0123456789', kind: 'document', title: 'Spec', path: `${DIR}/spec.md` };
  for (const call of [
    toolCall('list_artifacts', ok),
    created(ok, { state: 'running' }),
    created(ok, { isError: true }),
    toolCall('create_artifact', 'Artifact kind must be one of …'),
    created({ ...ok, kind: 'pdf' }),
    created({ ...ok, path: undefined }),
  ]) {
    assert.equal(parseArtifactToolCall(call.item), null, JSON.stringify(call.item));
  }
});

test('file edits count as artifact edits only by absolute path into an artifacts folder', () => {
  assert.equal(artifactFilePath(`${DIR}/deck.slides.jsx`), `${DIR}/deck.slides.jsx`);
  assert.equal(artifactFilePath('C:\\Users\\me\\.cairnly\\artifacts\\page\\page.html'), 'C:/Users/me/.cairnly/artifacts/page/page.html');
  assert.equal(artifactFilePath('/home/me/.cairnly/artifacts/page.html'), null, 'every artifact is a folder of its own');
  assert.equal(artifactFilePath(`${DIR}/assets/logo.png`), null, 'assets are not the artifact file');
  assert.equal(artifactFilePath(`${DIR}/notes.txt`), null);
  assert.equal(artifactFilePath('artifacts/q3.md'), null, 'relative paths resolve inside the workspace');
  assert.equal(artifactFilePath('/proj/src/artifacts.ts'), null);
  assert.equal(artifactFilePath('/proj/artifacts/'), null);
  assert.equal(artifactFilePath('/proj/docs/notes.md'), null);

  const target = `${DIR}/q3.md`;
  assert.equal(artifactFileEditPath(edit('edit_file', target).item), target);
  assert.equal(artifactFileEditPath(edit('hashline_edit', target).item), target);
  assert.equal(artifactFileEditPath(edit('write_file', target).item), target);
  assert.equal(artifactFileEditPath(edit('read_file', target).item), null);
  assert.equal(artifactFileEditPath(edit('edit_file', target, { isError: true }).item), null);
  assert.equal(artifactFileEditPath(edit('edit_file', target, { state: 'running' }).item), null);
  assert.equal(artifactFileEditPath(edit('edit_file', 'src/app.ts').item), null);
});

test('a message lists each artifact once: created ones, then files it only edited', () => {
  const timeline = [
    { kind: 'text', content: 'Here you go' },
    {
      kind: 'activity-group',
      steps: [
        { kind: 'reasoning', content: '…' },
        created({ artifact_id: 'art_aaaaaaaaaa', kind: 'html', title: 'Page', path: `${DIR}/page.html` }, { id: 'c1' }),
        edit('edit_file', `${DIR}/page.html`, { id: 'c2' }),
        edit('edit_file', `${DIR}/plan.plan.md`, { id: 'c3' }),
        edit('edit_file', 'src/app.ts', { id: 'c4' }),
      ],
    },
    { kind: 'activity-group', steps: [edit('hashline_edit', `${DIR}/plan.plan.md`, { id: 'c5' })] },
  ];
  // An image added to an artifact refreshes it too, whether the call named it by path or by id.
  const asset = (id: string, artifact: string, extra: Record<string, unknown> = {}) => ({
    kind: 'tool-call',
    item: { id, name: 'add_artifact_asset', state: 'completed', args: JSON.stringify({ artifact, source: 'https://example.com/a.png' }), output: 'Added assets/a.png', ...extra },
  });
  const withAssets = [
    ...timeline,
    { kind: 'activity-group', steps: [asset('c6', `${DIR}/page.html`), asset('c7', 'art_bbbbbbbbbb'), asset('c8', 'art_cccccccccc', { isError: true })] },
  ];
  assert.deepEqual(artifactActivity(withAssets).callIds, ['c1', 'c2', 'c3', 'c5', 'c6', 'c7']);
  assert.deepEqual(artifactActivity([withAssets[3]!]).edited, [`${DIR}/page.html`]);

  const activity = artifactActivity(timeline);

  assert.deepEqual(
    activity.created.map((result) => [result.artifactId, result.path, result.callId]),
    [['art_aaaaaaaaaa', `${DIR}/page.html`, 'c1']],
  );
  assert.deepEqual(activity.edited, [`${DIR}/plan.plan.md`], 'a file created in the message is not also "edited"');
  assert.deepEqual(activity.callIds, ['c1', 'c2', 'c3', 'c5'], 'every artifact write refreshes the panel');
  assert.deepEqual(artifactActivity([timeline[2]!]).created, [], 'an edit alone never auto-opens the panel');
});

test('code kinds run in the sandbox, Markdown kinds render as Markdown', () => {
  const component = "import { useState } from 'react';\nexport default function App() { return <p>hi</p>; }";
  const page = artifactSandboxPage('react', component, 'Counter');

  assert.ok(page?.startsWith('<!doctype html>'));
  assert.match(page!, /<script type="importmap">/, 'React artifacts run inside the shared React page');
  assert.equal(artifactSandboxPage('html', '<!doctype html><p>x</p>', 'Page'), '<!doctype html><p>x</p>');
  assert.equal(artifactSandboxPage('document', '# Notes', 'Notes'), null);
  assert.equal(artifactSandboxPage('plan', '# Plan', 'Plan'), null);
  assert.deepEqual(
    (['document', 'plan', 'html', 'react'] as const).map((kind) => artifactFileType(kind).language),
    [null, null, 'html', 'jsx'],
  );
});

test('artifact copy exists and is translated in both locales', () => {
  const en = locale('en');
  const zh = locale('zh-CN');
  // Every source file of the feature, so new components cannot ship untranslated copy.
  const root = new URL(`${ARTIFACT}/`, import.meta.url);
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => readFileSync(new URL(file, root), 'utf8'));
  const used = new Set(files.flatMap((file) => [...file.matchAll(/'(artifacts?_[a-z_]+)'/g)].map((match) => match[1])));
  used.add('artifacts_panel');
  used.add('picker_hint_artifacts');
  // Keys built per category or mode, and the New Chat page's.
  for (const category of ARTIFACT_CATEGORY_ORDER) {
    used.add(`artifact_category_${category}`);
    used.add(`artifact_category_${category}_hint`);
    used.add(`artifact_create_placeholder_${category}`);
    used.add(`artifact_intent_create_${category}`);
    used.add(`artifact_noun_${category}`);
  }
  for (const mode of ['create', 'fork', 'edit']) used.add(`artifact_intent_${mode}_hint`);
  for (const key of ['artifact_fork_title', 'artifact_intent_local_only', 'artifact_intent_change_placeholder']) used.add(key);
  for (const key of ['share_artifact_public', 'share_artifact_public_detail', 'share_artifact_now_public', 'share_artifact_now_link']) {
    used.add(key);
  }

  assert.ok(used.size >= 60, 'the panel and page are localized');
  const placeholders = (value: string) => [...value.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort();
  for (const key of used) {
    assert.equal(typeof en[key], 'string', `en is missing ${key}`);
    assert.equal(typeof zh[key], 'string', `zh-CN is missing ${key}`);
    assert.match(zh[key], /[一-鿿]/, `${key} should be Chinese`);
    assert.deepEqual(placeholders(zh[key]), placeholders(en[key]), `${key} placeholders drifted`);
  }
});


test('slides and posters render in the sandbox; categories map to kinds, skills and templates', () => {
  const deck = artifactSandboxPage('slides', 'export default [() => <div/>];', 'Deck');
  const poster = artifactSandboxPage('poster', "export const size = 'a4'; export default () => <div/>;", 'Poster');
  assert.match(deck!, /must export a non-empty array of slide components/);
  assert.match(poster!, /Poster size must be one of/);

  assert.deepEqual(ARTIFACT_CATEGORY_ORDER, ['docs', 'slides', 'posters', 'web']);
  assert.deepEqual(
    (['document', 'plan', 'slides', 'poster', 'react', 'html'] as const).map(artifactCategory),
    ['docs', 'docs', 'slides', 'posters', 'web', 'web'],
  );
  // Every category's skill is bundled, and its template is in the catalog.
  const bundle = JSON.parse(source('../../../data/runtime-bundle.json')) as { items: Array<{ kind: string; id: string }> };
  // The template catalog ships with the hosted marketplace; check it only when
  // a checkout carries it.
  const catalogPath = new URL('../../../data/workspace-templates/data.json', import.meta.url);
  const catalog = existsSync(catalogPath)
    ? JSON.parse(readFileSync(catalogPath, 'utf8')) as { workspace_templates: Array<{ category: string }> }
    : null;
  for (const category of ARTIFACT_CATEGORY_ORDER) {
    const { skill, template } = ARTIFACT_CATEGORIES[category];
    assert.ok(bundle.items.some((item) => item.kind === 'skill' && item.id === skill), skill);
    if (catalog) assert.ok(catalog.workspace_templates.some((entry) => entry.category === template), template);
  }

  const prompt = artifactCreationPrompt('slides', '  A deck for AI Day  ');
  assert.equal(prompt, 'Create a `slides` artifact. Load the `artifact-slides` skill first and follow it.\n\nA deck for AI Day');
  // A report is a designed page; Markdown only when the request asks for it.
  assert.equal(
    artifactCreationPrompt('docs', 'Q3 supplier review'),
    'Create a report artifact: a designed `html` page (a Markdown `document` only if the request asks for Markdown). ' +
      'Load the `artifact-reports` skill first and follow it.\n\nQ3 supplier review',
  );
});

test('the Artifacts page is a top-level destination whose files git keeps', () => {
  const routes = [
    '../src/renderer/src/routes/_app/artifacts.index.tsx',
    '../src/renderer/src/routes/_app/artifacts.shared.$shareId.tsx',
    '../src/renderer/src/routes/_app/artifacts.view.$artifactId.tsx',
  ];
  // The root .gitignore drops release and test-report artifacts/ folders; route files must stay visible to git.
  // check-ignore prints each ignored path and exits 1 when there are none.
  const check = spawnSync('git', ['check-ignore', '--no-index', ...routes.map((route) => new URL(route, import.meta.url).pathname)], {
    encoding: 'utf8',
  });
  assert.equal(check.stdout.trim(), '');
  assert.equal(check.status, 1);
  for (const name of ['en', 'zh-CN']) {
    const sidebar = JSON.parse(source(`../../../packages/localization/renderer/${name}/sidebar.json`)) as Record<string, string>;
    assert.equal(typeof sidebar.artifacts, 'string');
    assert.equal(typeof sidebar.artifacts_tooltip, 'string');
  }
});

const DECK_SOURCE = `function Layout({ title, children }) {
  return (
    <div className="flex h-full w-full flex-col px-32 py-24">
      <h2 className="text-7xl font-bold">{title}</h2>
      <div className="mt-16 flex-1">{children}</div>
      <img
        alt="logo"
        src="data:image/png;base64,AAAA"
      />
    </div>
  );
}
`;

function elementPick(overrides: Partial<ArtifactElementPick> = {}): ArtifactElementPick {
  return {
    tag: 'h2',
    text: 'Revenue grew 44%',
    attributes: { class: 'text-7xl font-bold' },
    index: 0,
    count: 1,
    source: { line: 4, tag: 'h2', exact: true },
    slide: 2,
    rect: { x: 0, y: 0, width: 10, height: 10 },
    ...overrides,
  };
}

test('a picked element maps to the lines its markup spans', () => {
  assert.deepEqual(elementLineRange(DECK_SOURCE, 4, 'h2'), { start: 4, end: 4 }, 'closed on its line');
  assert.deepEqual(elementLineRange(DECK_SOURCE, 3, 'div'), { start: 3, end: 10 }, 'closing tag at the same indentation');
  assert.deepEqual(elementLineRange(DECK_SOURCE, 6, 'img'), { start: 6, end: 9 }, 'a self-closing tag over several lines');
  assert.deepEqual(elementLineRange(DECK_SOURCE, 2, 'section'), { start: 2, end: 2 }, 'no such tag on the line');
  assert.equal(elementLineRange(DECK_SOURCE, 99, 'div'), null);

  const html = `<!doctype html>
<body>
  <!-- <p>not this one</p> -->
  <p>First</p>
  <script>document.write('<p>dynamic</p>')</script>
  <p class="x">
    Second
  </p>
</body>`;
  assert.equal(htmlElementLine(html, 'p', 1, 2), 6, 'comments and scripts hold no elements');
  assert.equal(htmlElementLine(html, 'p', 0, 3), null, 'the page has elements the source does not write');
  assert.deepEqual(
    pickLineRange('html', html, elementPick({ tag: 'p', index: 1, count: 2, source: null })),
    { start: 6, end: 8 },
  );
  assert.equal(pickLineRange('react', html, elementPick({ source: null })), null, 'module pages only trust source lines');
});

test('text selected in a rendered Markdown artifact maps back to its lines', () => {
  const doc = `# Q3 Battery Supplier Review

## 2. Findings

- **Supplier B** is 12% cheaper but [ships late](https://example.com/late).
- Quality is level.

| Supplier | Cost |
|---|---|
| B | 12% lower |
`;
  assert.deepEqual(markdownSelectionLines(doc, 'Supplier B is 12% cheaper but ships late'), { start: 5, end: 5 });
  assert.deepEqual(markdownSelectionLines(doc, 'Findings\n\nSupplier B is 12% cheaper but ships late.\nQuality is level.'), { start: 3, end: 6 });
  assert.equal(markdownSelectionLines(doc, 'B'), null, 'a short snippet found more than once is not placed');
  assert.equal(markdownSelectionLines(doc, 'nowhere in the file'), null);
});

test('element comments are annotations on the artifact, quoting what was picked', () => {
  const draft = elementAnnotationDraft({
    artifactId: 'art_0123456789',
    fileName: 'q3.slides.jsx',
    kind: 'slides',
    content: DECK_SOURCE,
    revision: 'sha256:abc',
    pick: elementPick(),
  });
  assert.deepEqual(draft.target, { kind: 'artifact', artifactId: 'art_0123456789', revision: 'sha256:abc', startLine: 4, endLine: 4 });
  assert.equal(
    draft.quotedText,
    [
      'Picked element: <h2> "Revenue grew 44%" on slide 2',
      'class="text-7xl font-bold"',
      'q3.slides.jsx, line 4 (its markup):',
      '      <h2 className="text-7xl font-bold">{title}</h2>',
    ].join('\n'),
  );

  const inside = elementAnnotationDraft({
    artifactId: 'art_0123456789',
    fileName: 'q3.slides.jsx',
    kind: 'slides',
    content: DECK_SOURCE,
    revision: 'sha256:abc',
    pick: elementPick({ tag: 'path', text: '', attributes: {}, slide: null, source: { line: 3, tag: 'div', exact: false } }),
  });
  assert.match(inside.quotedText, /^Picked element: <path>\nq3\.slides\.jsx, lines 3-10 \(the <div> it is inside\):\n {4}<div/);
  assert.equal(inside.target.endLine, 10);

  const unplaced = elementAnnotationDraft({
    artifactId: 'art_0123456789',
    fileName: 'page.html',
    kind: 'html',
    content: '<p>a</p>',
    revision: 'sha256:abc',
    pick: elementPick({ tag: 'button', text: '', attributes: { 'aria-label': 'Close' }, source: null, slide: null, count: 1 }),
  });
  assert.deepEqual(unplaced.target, { kind: 'artifact', artifactId: 'art_0123456789', revision: 'sha256:abc' });
  assert.equal(unplaced.quotedText, 'Picked element: <button> "Close"');
});

test('an edit chat names the file, its skill and editing in place, then the request', () => {
  const prompt = artifactEditPrompt(
    { kind: 'poster', title: 'AI Day', path: '/data/artifacts/ai-day.poster.jsx', source: null },
    '  Make it darker  ',
  );

  assert.equal(
    prompt,
    'Change the `poster` artifact "AI Day" at `/data/artifacts/ai-day.poster.jsx`. ' +
      'Load the `artifact-posters` skill first and follow it, and edit that file in place rather than creating a new artifact.' +
      '\n\nMake it darker',
  );
});

test('a fork chat changes the copy in place, credits the original and may retitle it', () => {
  const copy = {
    kind: 'react' as const,
    title: 'Copy of Support dashboard',
    path: '/data/artifacts/support-dashboard-2.jsx',
    source: { share_id: 'abcdefghijklmnopqrstuv', title: 'Support dashboard', owner_name: 'Ada' },
  };

  const prompt = artifactForkPrompt(copy, 'Our sales pipeline for Q4');
  const own = artifactForkPrompt({ ...copy, source: { title: 'Support dashboard', artifact_id: 'art_0123456789' } }, 'x');

  assert.match(prompt, /^Fork and edit "Support dashboard" by Ada: my copy is the `react` artifact at `\/data\/artifacts\/support-dashboard-2\.jsx`\. /);
  assert.match(prompt, /Load the `artifact-dashboards` skill first and follow it\./);
  assert.match(prompt, /leaving the original as it is/);
  assert.match(prompt, /give it a fitting title with `rename_artifact` if the change makes it something new\.\n\nOur sales pipeline for Q4$/);
  assert.match(own, /^Fork and edit "Support dashboard": my copy is /);
});

test("an artifact chat's first message reads back as what was asked, then the user's words", () => {
  const create = artifactCreationPrompt('posters', 'AI Day, 24 Oct\n\nBold and modern');
  assert.deepEqual(parseArtifactRequest(create), { mode: 'create', kind: 'poster', request: 'AI Day, 24 Oct\n\nBold and modern' });
  assert.deepEqual(parseArtifactRequest(artifactCreationPrompt('docs', 'Q3 review')), { mode: 'create', kind: 'document', request: 'Q3 review' });
  // Chats started before reports defaulted to a page keep their chip.
  const earlierDocs =
    'Create a report or document artifact: an `html` page or a Markdown `document`, whichever suits the request. ' +
    'Load the `artifact-reports` skill first and follow it.\n\nQ3 review';
  assert.deepEqual(parseArtifactRequest(earlierDocs), { mode: 'create', kind: 'document', request: 'Q3 review' });

  const fork = artifactForkPrompt(
    { kind: 'slides', title: 'Copy of "Q4" kickoff', path: '/d/artifacts/q4.slides.jsx', source: { share_id: 'abcdefghijklmnopqrstuv', title: '"Q4" kickoff', owner_name: 'Ada' } },
    'Make it ours',
  );
  assert.deepEqual(parseArtifactRequest(fork), { mode: 'fork', kind: 'slides', title: '"Q4" kickoff', owner: 'Ada', request: 'Make it ours' });

  const edit = artifactEditPrompt({ kind: 'html', title: 'Pricing page', path: '/d/artifacts/pricing.html', source: null }, 'Fix the header');
  assert.deepEqual(parseArtifactRequest(edit), { mode: 'edit', kind: 'html', title: 'Pricing page', request: 'Fix the header' });

  assert.equal(parseArtifactRequest('Create a poster for AI Day\n\nplease'), null, 'only the exact wording is read back');
  assert.equal(parseArtifactRequest('Create a `video` artifact. Load the `x` skill first and follow it.\n\nhi'), null);
  assert.equal(parseArtifactRequest('Just a question'), null);
});

test('an artifact chat travels to the New Chat page as an intent it reads', () => {
  for (const intent of [
    { mode: 'create', category: 'posters' },
    { mode: 'fork', artifactId: 'art_0123456789' },
    { mode: 'edit', artifactId: 'art_abcdefabcd' },
    { mode: 'remix', shareId: 'abcdefghijklmnopqrstuv' },
  ] as const) {
    assert.deepEqual(parseArtifactIntent(artifactIntentParam(intent)), intent);
  }
  assert.equal(artifactIntentParam({ mode: 'create', category: 'web' }), 'create:web');
  for (const bad of [undefined, 42, '', 'create', 'create:videos', 'fork:art_XYZ', 'edit:../../x', 'remix:short', 'delete:art_0123456789']) {
    assert.equal(parseArtifactIntent(bad), null, String(bad));
  }
  assert.ok(sameArtifactIntent({ mode: 'create', category: 'docs' }, { mode: 'create', category: 'docs' }));
  assert.ok(!sameArtifactIntent({ mode: 'create', category: 'docs' }, null));
});

test('an artifact a streaming message is writing counts as being built until the message stops', () => {
  const DIR = '/home/me/.cairnly/artifacts/deck';
  const running = { kind: 'tool-call', item: { id: 'w1', name: 'write_file', state: 'running', args: JSON.stringify({ path: `${DIR}/deck.slides.jsx` }) } };
  const partial = { kind: 'tool-call', item: { id: 'w2', name: 'edit_file', state: 'streaming', args: '{"path": "/home/me/.cairnly/arti' } };
  const activity = artifactActivity([{ kind: 'activity-group', steps: [running, partial] }]);
  assert.deepEqual(activity.writing, [`${DIR}/deck.slides.jsx`]);
  assert.deepEqual(activity.callIds, [], 'a write still running refreshes nothing yet');

  const first = Symbol('first');
  const second = Symbol('second');
  publishArtifactsInProgress(first, [`${DIR}/deck.slides.jsx`]);
  publishArtifactsInProgress(second, ['C:\\Users\\me\\.cairnly\\artifacts\\page.html']);
  assert.ok(isArtifactInProgress(`${DIR}/deck.slides.jsx`));
  assert.ok(isArtifactInProgress('C:/Users/me/.cairnly/artifacts/page.html'), 'paths compare /-separated');
  publishArtifactsInProgress(first, null);
  assert.ok(!isArtifactInProgress(`${DIR}/deck.slides.jsx`));
  assert.ok(isArtifactInProgress('C:\\Users\\me\\.cairnly\\artifacts\\page.html'), "one message finishing keeps another's work");
  publishArtifactsInProgress(second, []);
  assert.ok(!isArtifactInProgress('C:/Users/me/.cairnly/artifacts/page.html'));
});

test('an html report is shown and filtered with the documents, though it runs as a page', () => {
  assert.equal(artifactLook('html', true), 'document');
  assert.equal(artifactLook('html', false), 'html');
  assert.equal(artifactLook('react', true), 'react', 'only html can be a report');
  assert.equal(artifactCategory(artifactLook('html', true)), 'docs');
});


test('the public gallery opens most popular first, in the order the web client ranks it', () => {
  const item = (title: string, updatedAt: string) => ({
    kind: 'poster' as const,
    title,
    updatedAt,
    createdAt: updatedAt,
    searchText: [],
  });
  // As the web client answers: ranked, not by date.
  const ranked = [item('Most liked', '2026-01-01'), item('Newest', '2026-10-01'), item('Oldest', '2025-01-01')];

  assert.deepEqual(PUBLIC_SORTS[0], 'popular');
  assert.ok(PUBLIC_SORTS.includes('popular') && !LIBRARY_SORTS.includes('popular'), 'only the gallery has it');
  assert.deepEqual(sortItems(ranked, 'popular').map((entry) => entry.title), ['Most liked', 'Newest', 'Oldest']);
  assert.deepEqual(sortItems(ranked, 'updated').map((entry) => entry.title), ['Newest', 'Most liked', 'Oldest']);
});

test('pressing the vote already cast takes it back, and fresh counts replace only that artifact', () => {
  assert.equal(nextVote(0, 1), 1);
  assert.equal(nextVote(undefined, -1), -1);
  assert.equal(nextVote(1, 1), 0, 'liking again takes the like back');
  assert.equal(nextVote(1, -1), -1, 'a dislike replaces a like');

  const stale = {
    share_id: 'abcdefghijklmnop',
    url: 'https://cairnly/share/artifact/abcdefghijklmnop',
    title: 'Deck',
    kind: 'slides' as const,
    version: 1,
    is_owner: false,
    likes: 1,
    dislikes: 0,
    forks: 0,
    my_vote: 0 as const,
    created_at: '2026-10-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
  };
  const fresh = { ...stale, likes: 2, dislikes: 1, forks: 3, my_vote: 1 as const, title: 'Renamed' };
  const other = { ...stale, share_id: 'zzzzzzzzzzzzzzzz' };

  assert.deepEqual(withReactions(stale, fresh), { ...stale, likes: 2, dislikes: 1, forks: 3, my_vote: 1 });
  assert.equal(withReactions(other, fresh), other, 'another artifact is left alone');
  assert.equal(withReactions(stale, fresh).title, 'Deck', 'only the reactions change');
});

test('the reaction and share copy is translated', () => {
  const en = locale('en');
  const zh = locale('zh-CN');
  const keys = [
    'artifacts_sort_popular',
    'artifact_reactions',
    'artifact_like',
    'artifact_dislike',
    'artifact_copies',
    'artifact_vote_failed',
    'share_artifact_public',
    'share_artifact_public_detail',
    'share_artifact_reactions',
  ];
  for (const key of keys) {
    assert.equal(typeof en[key], 'string', `en is missing ${key}`);
    assert.equal(typeof zh[key], 'string', `zh-CN is missing ${key}`);
  }
  assert.match(en.share_artifact_public, /List in Public/);
  assert.match(en.share_artifact_reactions, /\{\{likes\}\}.*\{\{dislikes\}\}.*\{\{forks\}\}/);
  assert.match(zh.share_artifact_reactions, /\{\{likes\}\}.*\{\{dislikes\}\}.*\{\{forks\}\}/);
});
