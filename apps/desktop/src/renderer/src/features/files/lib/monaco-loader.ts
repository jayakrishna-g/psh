import * as monaco from 'monaco-editor';
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker';
import JsonWorker from 'monaco-editor/language/json/json.worker.js?worker';
import CssWorker from 'monaco-editor/language/css/css.worker.js?worker';
import HtmlWorker from 'monaco-editor/language/html/html.worker.js?worker';
import TsWorker from 'monaco-editor/language/typescript/ts.worker.js?worker';
import { installMonacoTheme } from './monaco-theme';

// This module is lazy-loaded by the editor. Every worker ships with Desktop;
// opening a file never downloads executable code from a CDN.
globalThis.MonacoEnvironment = {
  getWorker(_moduleId, label) {
    if (label === 'json') return new JsonWorker();
    if (['css', 'scss', 'less'].includes(label)) return new CssWorker();
    if (['html', 'handlebars', 'razor'].includes(label))
      return new HtmlWorker();
    if (['typescript', 'javascript'].includes(label)) return new TsWorker();
    return new EditorWorker();
  },
};

// Project semantics belong to Runtime language providers in phase 2. The
// bundled TS worker still offers syntax checking and document-local assistance.
monaco.typescript.typescriptDefaults.setDiagnosticsOptions({
  noSemanticValidation: true,
});
monaco.typescript.javascriptDefaults.setDiagnosticsOptions({
  noSemanticValidation: true,
});

installMonacoTheme(monaco);

export function languageForPath(path: string): string {
  const basename = path.split('/').at(-1) ?? path;
  const languages = monaco.languages.getLanguages();
  const lower = basename.toLowerCase();
  return (
    languages.find((language) =>
      language.filenames?.some((file) => file.toLowerCase() === lower),
    )?.id ??
    languages.find((language) =>
      language.extensions?.some((ext) => lower.endsWith(ext)),
    )?.id ??
    'plaintext'
  );
}

export { monaco };
