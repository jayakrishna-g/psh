import type { editor } from 'monaco-editor';

export type ActiveCodeEditor = {
  editor: editor.IStandaloneCodeEditor;
  workspaceId?: string;
  path: string;
  save?: () => void;
};

let active: ActiveCodeEditor | null = null;

export function setActiveCodeEditor(value: ActiveCodeEditor): void {
  active = value;
}
export function clearActiveCodeEditor(
  editor: editor.IStandaloneCodeEditor,
): void {
  if (active?.editor === editor) active = null;
}
export function getActiveCodeEditor(): ActiveCodeEditor | null {
  return active;
}
export function runCodeEditorAction(id: string): void {
  active?.editor.focus();
  void active?.editor.getAction(id)?.run();
}
export function revealEditorLine(line: number, column = 1): void {
  if (!active) return;
  const position = active.editor
    .getModel()
    ?.validatePosition({ lineNumber: line, column });
  if (!position) return;
  active.editor.setPosition(position);
  active.editor.revealPositionInCenter(position);
  active.editor.focus();
}
