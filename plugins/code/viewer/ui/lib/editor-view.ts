import type { Disposable, UiContext } from '@cyborg-harness/contracts';
import type { EditorData, Problem } from '../../protocol.ts';
import { cy, el } from './dom.ts';
import { isDark, type TextEditorFactory } from './ports.ts';

// Окно редактора для `cyborg.editor`: Monaco с текстом, который передал вызвавший плагин, «Сохранить» и «Отменить». С схемой (`openWithValidation`) текст проверяет главная часть
// (`viewer.validate`): замечания идут маркерами и списком, а сохранить текст с замечаниями нельзя - он остаётся в редакторе.

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export function mountEditor(root: HTMLElement, ctx: UiContext, make: TextEditorFactory): Disposable {
  const modal = ctx.modal;
  if (modal === undefined) throw new Error('окно редактора открывается только как модальное');
  const data = modal.data as EditorData;
  const sheet = el('link', { rel: 'stylesheet', href: new URL('./view.css', import.meta.url).href });
  const host = el('div', { id: 'monaco', className: 'monaco-host' });
  const problems = el('ul', { id: 'problems', className: 'problems' });
  problems.setAttribute('role', 'alert');
  const save = cy('cy-button', { id: 'save', textContent: 'Сохранить', variant: 'primary' });
  save.setAttribute('variant', 'primary');
  const cancel = cy('cy-button', { id: 'cancel', textContent: 'Отменить' });
  const buttons = el('div', { id: 'buttons' });
  buttons.append(cancel, save);
  root.className = 'editor';
  root.append(sheet, host, problems, buttons);

  const editor = make(host, { text: data.text, language: data.language, dark: isDark(ctx.theme.tokens), fontFamily: ctx.theme.tokens['--cy-font-mono'] });
  let generation = 0;
  let disposed = false;

  const show = (list: readonly Problem[]): void => {
    editor.setProblems(list);
    problems.replaceChildren(...list.map((p) => el('li', { textContent: `${String(p.line)}:${String(p.column)} ${p.message}` })));
  };
  /** Замечания к тексту сейчас; без схемы проверки нет. Ответ на устаревший текст отбрасывается (`null`). */
  async function check(): Promise<Problem[] | null> {
    if (data.schema === null) return [];
    const mine = ++generation;
    const found = (await ctx.commands.run('viewer.validate', editor.getValue(), data.schema)) as Problem[];
    return mine === generation && !disposed ? found : null;
  }
  const finish = (result: unknown): void => void modal.close(result).catch(() => undefined);

  async function submit(): Promise<void> {
    const text = editor.getValue();
    const found = await check();
    if (found === null) return;
    show(found);
    if (found.length === 0) finish({ saved: true, text });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = editor.onChange(() => {
    // Ответ проверки на прежний текст несёт строки, которых в новом тексте может не быть.
    generation++;
    clearTimeout(timer);
    if (data.schema === null) return;
    timer = setTimeout(
      () =>
        void check()
          .then((found) => found && show(found))
          .catch((e: unknown) => show([{ line: 1, column: 1, message: messageOf(e) }])),
      150,
    );
  });
  const fail = (e: unknown): void => show([{ line: 1, column: 1, message: messageOf(e) }]);
  save.addEventListener('click', () => void submit().catch(fail));
  cancel.addEventListener('click', () => finish({ saved: false }));
  editor.onSave(() => void submit().catch(fail));
  const themed = ctx.theme.onChange((tokens) => editor.setDark(isDark(tokens)));
  if (data.schema !== null) void check().then((found) => found && show(found)).catch(fail);
  editor.focus();
  return {
    dispose() {
      disposed = true;
      clearTimeout(timer);
      changed.dispose();
      themed.dispose();
      editor.dispose();
    },
  };
}
