/// <reference types="vite/client" />
import { editor, KeyCode, KeyMod, typescript, Uri } from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker";
import TypeScriptWorker from "monaco-editor/languages/features/typescript/ts.worker.js?worker";
import JsonWorker from "monaco-editor/languages/features/json/json.worker.js?worker";
import CssWorker from "monaco-editor/languages/features/css/css.worker.js?worker";
import HtmlWorker from "monaco-editor/languages/features/html/html.worker.js?worker";

globalThis.MonacoEnvironment = {
  getWorker(_, label) {
    switch (label) {
      case "typescript": case "javascript": return new TypeScriptWorker();
      case "json": return new JsonWorker();
      case "css": case "scss": case "less": return new CssWorker();
      case "html": case "handlebars": case "razor": return new HtmlWorker();
      default: return new EditorWorker();
    }
  },
};
for (const defaults of [typescript.typescriptDefaults, typescript.javascriptDefaults]) {
  defaults.setCompilerOptions({
    ...defaults.getCompilerOptions(), target: typescript.ScriptTarget.ESNext, jsx: typescript.JsxEmit.ReactJSX,
    allowJs: true, checkJs: true, allowNonTsExtensions: true, module: typescript.ModuleKind.ESNext,
  });
  defaults.setDiagnosticsOptions({ noSemanticValidation: false, noSyntaxValidation: false });
}

function watchTheme() {
  const apply = () => editor.setTheme(document.documentElement.dataset.theme === "dark" ? "vs-dark" : "vs");
  const observer = new MutationObserver(apply);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  apply();
  return () => observer.disconnect();
}

export function createCodeEditor(host: HTMLElement, path: string, value: string, actions: {
  change(content: string): void; save(): void; suggest(): void;
}) {
  const model = editor.createModel(value, undefined, Uri.from({ scheme: "file", path: "/" + path }));
  model.setEOL(editor.EndOfLineSequence.LF);
  const syncTheme = watchTheme();
  const panes: editor.IStandaloneCodeEditor[] = [];
  let active: editor.IStandaloneCodeEditor;
  const add = (element: HTMLElement) => {
    const pane = editor.create(element, {
      model, automaticLayout: true, ariaLabel: "Editando " + path, fontSize: 14, minimap: { enabled: true },
      scrollBeyondLastLine: false, fixedOverflowWidgets: true, quickSuggestions: true, renderValidationDecorations: "on",
    });
    pane.onDidFocusEditorText(() => { active = pane; });
    pane.addCommand(KeyMod.CtrlCmd | KeyCode.KeyS, actions.save);
    pane.addCommand(KeyMod.CtrlCmd | KeyCode.KeyI, actions.suggest);
    panes.push(pane);
    return pane;
  };
  active = add(host);
  active.focus();
  const change = model.onDidChangeContent(() => actions.change(model.getValue()));
  return {
    selection() {
      const range = active.getSelection();
      return range ? { start: model.getOffsetAt(range.getStartPosition()), end: model.getOffsetAt(range.getEndPosition()) } : null;
    },
    selectAll() { active.focus(); active.setSelection(model.getFullModelRange()); },
    replace(start: number, end: number, text: string) {
      const from = model.getPositionAt(start);
      const to = model.getPositionAt(end);
      active.pushUndoStop();
      active.executeEdits("eleazar", [{ text, range: { startLineNumber: from.lineNumber, startColumn: from.column, endLineNumber: to.lineNumber, endColumn: to.column } }]);
      active.pushUndoStop();
      active.focus();
    },
    readOnly(value: boolean) { panes.forEach((pane) => pane.updateOptions({ readOnly: value })); },
    split(element: HTMLElement) {
      const second = add(element);
      return () => {
        if (active === second) active = panes[0]!;
        if (panes.pop() === second) second.dispose();
      };
    },
    dispose() { change.dispose(); panes.splice(0).forEach((pane) => pane.dispose()); model.dispose(); syncTheme(); },
  };
}

export function createComparison(host: HTMLElement, path: string, original: string, replacement: string, sideBySide: boolean) {
  const diff = editor.createDiffEditor(host, { automaticLayout: true, renderSideBySide: sideBySide, useInlineViewWhenSpaceIsLimited: false,
    diffWordWrap: "on", wordWrap: "on", lineNumbersMinChars: 2,
    readOnly: true, originalEditable: false, minimap: { enabled: false }, scrollBeyondLastLine: false });
  const language = editor.getModel(Uri.from({ scheme: "file", path: "/" + path }))?.getLanguageId();
  const before = editor.createModel(original, language);
  const after = editor.createModel(replacement, language);
  diff.setModel({ original: before, modified: after });
  return () => { diff.dispose(); before.dispose(); after.dispose(); };
}
