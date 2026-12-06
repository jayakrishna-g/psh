import { useEffect, type RefObject } from "react";

const EDITOR =
  '.cairnling-quick-form textarea, .cairnling-conversation textarea, .cairnling-conversation [data-composer-editor] [contenteditable="true"]';
const CARET_KEYS = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
]);

function caretProgress(editor: HTMLElement): number | null {
  const text =
    editor instanceof HTMLTextAreaElement
      ? editor.value
      : (editor.textContent ?? "");
  if (!text.trim()) return null;
  const style = getComputedStyle(editor);
  const width = Math.max(
    1,
    editor.clientWidth -
      parseFloat(style.paddingLeft || "0") -
      parseFloat(style.paddingRight || "0"),
  );
  let caret = text.length;
  if (editor instanceof HTMLTextAreaElement) {
    caret = editor.selectionEnd ?? caret;
  } else {
    const selection = window.getSelection();
    if (
      selection?.rangeCount &&
      selection.focusNode &&
      editor.contains(selection.focusNode)
    ) {
      const range = document.createRange();
      range.setStart(selection.focusNode, selection.focusOffset);
      range.collapse(true);
      const rect = range.getBoundingClientRect();
      if (rect.height > 0) {
        const left =
          editor.getBoundingClientRect().left +
          parseFloat(style.paddingLeft || "0");
        return Math.max(0, Math.min(1, (rect.left - left) / width));
      }
      range.selectNodeContents(editor);
      range.setEnd(selection.focusNode, selection.focusOffset);
      caret = range.toString().length;
    }
  }
  // Textareas do not expose a caret rect. Approximate its current wrapped line
  // instead of mirroring the editor or measuring text on every keystroke.
  const columns = Math.max(
    1,
    Math.floor(width / ((parseFloat(style.fontSize) || 14) * 0.55)),
  );
  const line = text.slice(0, caret).split("\n").at(-1) ?? "";
  return (line.length % columns) / columns;
}

/** Local, decorative SVG feedback. No React state, IPC or animation restarts. */
export function usePetTypingGaze(
  stage: RefObject<HTMLDivElement | null>,
  enabled: boolean,
) {
  useEffect(() => {
    const root = stage.current;
    if (!enabled || !root) return;
    let frame: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const eyes = () =>
      root.querySelectorAll<SVGElement>(".cairnling-pet .cairnling-eye-gaze");
    const reset = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (timer !== undefined) clearTimeout(timer);
      frame = timer = undefined;
      eyes().forEach((eye) => {
        eye.style.transform = "";
      });
    };
    const editorFor = (event: Event) => {
      const editor =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>(EDITOR)
          : null;
      if (
        !editor ||
        !root.contains(editor) ||
        editor.closest("[hidden]") ||
        editor.getAttribute("aria-disabled") === "true"
      )
        return null;
      if (
        editor instanceof HTMLTextAreaElement &&
        (editor.disabled || editor.readOnly)
      )
        return null;
      return editor;
    };
    const update = (event: Event) => {
      if (event instanceof KeyboardEvent && !CARET_KEYS.has(event.key)) return;
      const editor = editorFor(event);
      if (!editor) return;
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (timer !== undefined) clearTimeout(timer);
      // Coalesce rapid input/caret events; there is no background animation loop.
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (
          editor !== document.activeElement &&
          !editor.contains(document.activeElement)
        ) {
          reset();
          return;
        }
        const progress = caretProgress(editor);
        if (progress === null) {
          reset();
          return;
        }
        const x = Math.round((progress * 10 - 5) * 100) / 100;
        eyes().forEach((eye) => {
          eye.style.transform = `translate(${x}px, 4px)`;
        });
        timer = setTimeout(reset, 900);
      });
    };
    const blur = (event: Event) => {
      if (editorFor(event)) reset();
    };
    root.addEventListener("input", update);
    root.addEventListener("select", update);
    root.addEventListener("keyup", update);
    root.addEventListener("pointerup", update);
    root.addEventListener("focusout", blur);
    root.addEventListener("submit", reset);
    window.addEventListener("blur", reset);
    return () => {
      root.removeEventListener("input", update);
      root.removeEventListener("select", update);
      root.removeEventListener("keyup", update);
      root.removeEventListener("pointerup", update);
      root.removeEventListener("focusout", blur);
      root.removeEventListener("submit", reset);
      window.removeEventListener("blur", reset);
      reset();
    };
  }, [stage, enabled]);
}
