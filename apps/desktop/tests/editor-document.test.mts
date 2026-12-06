import assert from 'node:assert/strict';
import test from 'node:test';
import type { editor } from 'monaco-editor';
import {
  acquireEditorDocument,
  editorDocumentUri,
  saveAllEditorDocuments,
} from '../src/renderer/src/features/files/lib/editor-document.ts';
import {
  parsePaletteQuery,
  parseFileQuery,
  searchPaletteFiles,
} from '../src/renderer/src/features/command-palette/lib/palette-search.ts';

function model(initial: string) {
  let content = initial;
  const listeners = new Set<() => void>();
  return {
    getValue: () => content,
    setValue: (value: string) => {
      content = value;
      listeners.forEach((cb) => cb());
    },
    onDidChangeContent: (cb: () => void) => {
      listeners.add(cb);
      return { dispose: () => listeners.delete(cb) };
    },
    dispose: () => {
      listeners.clear();
    },
  } as unknown as editor.ITextModel;
}

test('document identity includes workspace and encodes special filename characters', () => {
  assert.equal(
    editorDocumentUri('ws_remote', 'src/hello #?.cpp'),
    'cairnly-workspace://ws_remote/src/hello%20%23%3F.cpp',
  );
  assert.notEqual(
    editorDocumentUri('ws_a', 'main.py'),
    editorDocumentUri('ws_b', 'main.py'),
  );
});

test('two views share their model, save owner and saved notifications', async () => {
  const saved: string[] = [];
  const persist = async (content: string, revision: string) => {
    saved.push(`${revision}:${content}`);
    return {
      status: 'saved' as const,
      path: 'main.py',
      revision: 'next',
      sizeBytes: content.length,
    };
  };
  let notifications = 0;
  const first = acquireEditorDocument('ws_shared', 'main.py', {
    initialRevision: 'base',
    initialContent: 'old',
    persist,
    onSaved: () => notifications++,
  });
  const second = acquireEditorDocument('ws_shared', 'main.py', {
    initialRevision: 'stale',
    initialContent: 'stale',
    persist,
    onSaved: () => notifications++,
  });
  assert.equal(first.document, second.document);
  const text = model('old');
  first.document.attachModel(text);
  text.setValue('new');
  assert.equal(second.document.getContent(), 'new');
  await saveAllEditorDocuments('ws_shared');
  assert.deepEqual(saved, ['base:new']);
  assert.equal(notifications, 2);
  first.release();
  second.release();
});

test('undo is clean and discard restores shared text', async () => {
  const acquired = acquireEditorDocument('ws_undo', 'main.cpp', {
    initialRevision: 'base',
    initialContent: 'original',
    persist: async () => {
      throw new Error('no write expected');
    },
    onSaved: () => {},
  });
  const text = model('original');
  acquired.document.attachModel(text);
  text.setValue('edit');
  text.setValue('original');
  assert.equal(acquired.document.coordinator.getState().status, 'saved');
  await acquired.document.coordinator.flush();
  text.setValue('second edit');
  acquired.document.coordinator.abandon();
  assert.equal(text.getValue(), 'original');
  assert.equal(acquired.document.coordinator.getState().status, 'saved');
  acquired.release();
});

test('dirty documents survive remount and failed Save All', async () => {
  const options = {
    initialRevision: 'base',
    initialContent: 'old',
    persist: async () => {
      throw new Error('offline');
    },
    onSaved: () => {},
  };
  const acquired = acquireEditorDocument('ws_reopen', 'main.ts', options);
  const text = model('old');
  acquired.document.attachModel(text);
  text.setValue('unsaved');
  acquired.release();
  await Promise.resolve();
  const reopened = acquireEditorDocument('ws_reopen', 'main.ts', options);
  assert.equal(reopened.document.getContent(), 'unsaved');
  await assert.rejects(
    saveAllEditorDocuments('ws_reopen'),
    /could not be saved/,
  );
  assert.equal(reopened.document.getContent(), 'unsaved');
  reopened.document.coordinator.abandon();
  reopened.release();
});

test('palette parses modes and file line/column locations', () => {
  assert.deepEqual(parsePaletteQuery('> save all'), {
    mode: 'commands',
    search: 'save all',
  });
  assert.deepEqual(parsePaletteQuery('/src/main.cpp:10:4'), {
    mode: 'files',
    search: 'src/main.cpp:10:4',
  });
  assert.deepEqual(parsePaletteQuery(':12:3'), {
    mode: 'line',
    search: '',
    line: 12,
    column: 3,
  });
  assert.deepEqual(parsePaletteQuery(':0'), { mode: 'line', search: '' });
  assert.deepEqual(parseFileQuery('src/main.cpp:10:4'), {
    search: 'src/main.cpp',
    line: 10,
    column: 4,
  });
});

test('Quick Open uses fuzzy paths and filters stale recent entries', () => {
  const paths = ['src/main.cpp', 'src/main.py', 'README.md'];
  assert.deepEqual(
    searchPaletteFiles(paths, '', ['deleted.ts', 'README.md'], 2),
    ['README.md', 'src/main.cpp'],
  );
  assert.equal(searchPaletteFiles(paths, 's/mcpp')[0], 'src/main.cpp');
  assert.deepEqual(searchPaletteFiles(paths, 'doesnotexist'), []);
});

test('a released view can read the last clean snapshot while its document is reacquired', async () => {
  const options = {
    initialRevision: 'base', initialContent: 'initial',
    persist: async () => { throw new Error('no write expected'); }, onSaved: () => {},
  };
  const acquired = acquireEditorDocument('ws_disposal', 'main.cpp', options);
  let disposed = false;
  const text = model('snapshot');
  text.getValue = () => { if (disposed) throw new Error('Model is disposed!'); return 'snapshot'; };
  text.dispose = () => { disposed = true; };
  acquired.document.attachModel(text);
  acquired.release();
  await Promise.resolve();
  assert.equal(disposed, true);
  assert.equal(acquired.document.model, null);
  assert.equal(acquired.document.getContent(), 'snapshot');
  const reopened = acquireEditorDocument('ws_disposal', 'main.cpp', options);
  assert.notEqual(reopened.document, acquired.document);
  reopened.release();
});
