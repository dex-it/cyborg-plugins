import * as monaco from 'monaco-editor';
import { languageOf } from './language.ts';
import { differsFromHead, type CodeFactory, type CodeView, type TextEditorFactory } from './ports.ts';

// Настоящий Monaco за портами `ports.ts`: ради него существует этот файл, остальной вид его не знает. Воркер - файл того же origin (`blob:` политика вида закрывает, PL-05);
// языковые службы (подсказки, проверка) выключены: вид только читает, а их воркеры весили бы 12 МБ только у TypeScript. Подсветка языков - из таблиц Monarch в самом редакторе.

declare global {
  // eslint-disable-next-line no-var
  var MonacoEnvironment: monaco.Environment | undefined;
}

globalThis.MonacoEnvironment = {
  getWorker: () => new Worker(new URL('./editor.worker.js', import.meta.url)),
};

const OFF = {
  completionItems: false,
  hovers: false,
  documentSymbols: false,
  definitions: false,
  references: false,
  documentHighlights: false,
  rename: false,
  colors: false,
  foldingRanges: false,
  diagnostics: false,
  selectionRanges: false,
  documentFormattingEdits: false,
  documentRangeFormattingEdits: false,
  signatureHelp: false,
  onTypeFormattingEdits: false,
  links: false,
};
const services: readonly { setModeConfiguration(config: object): void }[] = [
  monaco.json.jsonDefaults,
  monaco.css.cssDefaults,
  monaco.css.scssDefaults,
  monaco.css.lessDefaults,
  monaco.html.htmlDefaults,
  monaco.html.handlebarDefaults,
  monaco.html.razorDefaults,
  monaco.typescript.typescriptDefaults,
  monaco.typescript.javascriptDefaults,
];
// Окраска JSON идёт из главного потока (`tokens`), остальное - из воркера, которого у вида нет.
for (const service of services) service.setModeConfiguration(service === monaco.json.jsonDefaults ? { ...OFF, tokens: true } : OFF);

const scheme = (dark: boolean): string => (dark ? 'vs-dark' : 'vs');
const FONT_SIZE = 13;

/** Ссылка в тексте: открывает её человек, а не редактор (`window.open` фрейму закрыт). Обработчик один на окно: ставит последний показанный просмотр. */
let openLink: ((url: string) => void) | undefined;
monaco.editor.registerLinkOpener({
  open(uri) {
    if (uri.scheme !== 'http' && uri.scheme !== 'https') return false;
    openLink?.(uri.toString(true));
    return true;
  },
});

/** Строка по номеру в центр окна и кратко подсвечена (`revealLine` ai-cyborg). */
function revealLine(editor: monaco.editor.ICodeEditor, line: number): void {
  const model = editor.getModel();
  if (!model) return;
  const target = Math.min(Math.max(1, Math.trunc(line)), model.getLineCount());
  editor.revealLineInCenter(target);
  editor.setPosition({ lineNumber: target, column: 1 });
  const mark = editor.createDecorationsCollection([{ range: { startLineNumber: target, startColumn: 1, endLineNumber: target, endColumn: 1 }, options: { isWholeLine: true, className: 'viewer-target-line' } }]);
  window.setTimeout(() => mark.clear(), 2000);
  editor.focus();
}

export const monacoCode: CodeFactory = (host, options): CodeView => {
  const language = languageOf(monaco.languages.getLanguages(), options.path);
  const common = { theme: scheme(options.dark), automaticLayout: true, fontSize: FONT_SIZE, scrollBeyondLastLine: false, ...(options.fontFamily !== undefined && { fontFamily: options.fontFamily }) };
  let editor: monaco.editor.IStandaloneCodeEditor | undefined;
  let diff: monaco.editor.IStandaloneDiffEditor | undefined;
  openLink = options.onLink;
  host.addEventListener('focusin', () => (openLink = options.onLink));

  const dropEditor = (): void => {
    editor?.getModel()?.dispose();
    editor?.dispose();
    editor = undefined;
  };
  const dropDiff = (): void => {
    const model = diff?.getModel();
    diff?.dispose();
    model?.original.dispose();
    model?.modified.dispose();
    diff = undefined;
  };

  return {
    show(content, head) {
      if (differsFromHead(content, head)) {
        dropEditor();
        if (!diff) {
          host.replaceChildren();
          diff = monaco.editor.createDiffEditor(host, { ...common, readOnly: true, originalEditable: false, renderSideBySide: false });
          diff.setModel({ original: monaco.editor.createModel(head, language), modified: monaco.editor.createModel(content, language) });
          return;
        }
        const model = diff.getModel();
        if (model?.original.getValue() !== head) model?.original.setValue(head);
        if (model?.modified.getValue() !== content) model?.modified.setValue(content);
        return;
      }
      dropDiff();
      if (!editor) {
        host.replaceChildren();
        editor = monaco.editor.create(host, { ...common, value: content, language, readOnly: true });
      } else if (editor.getValue() !== content) editor.getModel()?.setValue(content);
    },
    reveal(line) {
      const target = editor ?? diff?.getModifiedEditor();
      if (target) revealLine(target, line);
    },
    setDark(dark) {
      monaco.editor.setTheme(scheme(dark));
    },
    dispose() {
      dropEditor();
      dropDiff();
    },
  };
};

export const monacoEditor: TextEditorFactory = (host, options) => {
  const language = options.language === 'text' ? 'plaintext' : options.language;
  const editor = monaco.editor.create(host, {
    value: options.text,
    language,
    theme: scheme(options.dark),
    automaticLayout: true,
    fontSize: FONT_SIZE,
    scrollBeyondLastLine: false,
    minimap: { enabled: false },
    tabSize: 2,
    ...(options.language === 'markdown' && { wordWrap: 'on' as const }),
    ...(options.fontFamily !== undefined && { fontFamily: options.fontFamily }),
  });
  let save: (() => void) | undefined;
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => save?.());
  return {
    getValue: () => editor.getValue(),
    setValue: (text) => editor.setValue(text),
    reveal: (line) => revealLine(editor, line),
    setProblems(problems) {
      const model = editor.getModel();
      if (!model) return;
      monaco.editor.setModelMarkers(
        model,
        'viewer',
        problems.map((p) => ({
          severity: monaco.MarkerSeverity.Error,
          message: p.message,
          startLineNumber: p.line,
          startColumn: p.column,
          endLineNumber: p.line,
          endColumn: model.getLineMaxColumn(Math.min(p.line, model.getLineCount())),
        })),
      );
    },
    onChange: (listener) => editor.onDidChangeModelContent(listener),
    onSave(listener) {
      save = listener;
    },
    focus: () => editor.focus(),
    setDark: (dark) => monaco.editor.setTheme(scheme(dark)),
    dispose() {
      editor.getModel()?.dispose();
      editor.dispose();
    },
  };
};
