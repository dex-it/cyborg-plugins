// Вид Markdown (фича 16, FR-16001..FR-16006) и сценарий S20: документ, правка по кнопке, сохранение, конфликт с диском, закрытие вкладки с несохранённой правкой.
// Ядро и `viewer` настоящие, диалоги - слой диалогов ядра; рендер, Monaco и DOM подменены (санитайзер - `markdown.test.ts`).

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { until as untilDom } from './dom.ts';
import { lossGuard, mounted, repo, rig, until, type Mounted, type Rig } from './kit.ts';

const BUTTONS: Record<string, string> = { edit: 'md-edit', save: 'md-save', done: 'md-done', diff: 'md-diff' };
const button = (m: Mounted, name: keyof typeof BUTTONS) => m.root.find(BUTTONS[name] ?? name);

const dialogOf = (t: Rig, title: RegExp) =>
  until(`диалог ${String(title)}`, () => {
    const d = t.kernel.window.dialog;
    return d && d.spec.kind === 'ask' && title.test(d.spec.title) ? d : undefined;
  });
const buttonsOf = (d: { spec: unknown }): string[] => (d.spec as { buttons: { id: string }[] }).buttons.map((b) => b.id);
const unsavedReports = (m: Mounted): unknown[] => m.ui.commands.filter((c) => c.name === 'viewer.unsaved').map((c) => c.args[0]);
const tabLabel = (m: Mounted): string => m.tabs.tabs[0]?.label ?? '';

/** Открывает файл Markdown и ждёт документ. */
async function openDoc(m: Mounted, file: string): Promise<string> {
  const before = m.md.rendered.length;
  const doc = await m.open(file);
  await untilDom(() => m.md.rendered.length > before, 'документ показан');
  return doc;
}
/** «Править» и ввод текста. */
async function startEdit(m: Mounted, text?: string) {
  const before = m.md.text.made.length;
  button(m, 'edit').click();
  const editor = await untilDom(() => m.md.text.made.length > before && m.md.text.made.at(-1), 'редактор исходника');
  if (text !== undefined) editor.type(text);
  return editor;
}

describe('Markdown: документ вместо исходника (FR-16001, FR-16002)', () => {
  it('файл .md открыт отрендеренным документом, а не редактором кода; корень ссылок - корень репозитория; есть «Править»', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const file = r.write('docs/a.md', '# Привет\n');
      await openDoc(m, file);
      const shown = m.md.rendered[0];
      assert.equal(shown?.source, '# Привет\n');
      assert.deepEqual({ path: shown?.options.path, root: shown?.options.root }, { path: file, root: r.dir });
      assert.equal(m.code.made.length, 0, 'Monaco для документа не нужен');
      assert.equal(m.root.find('bodies').findAll((e) => e.className === 'md-view').length, 1);
      assert.ok(button(m, 'edit'));
      await m.open(r.write('b.ts', 'let b;\n'));
      await untilDom(() => m.code.made[0], 'код остаётся кодом');
      assert.equal(m.root.find('md-actions').children.length, 0, 'у не-Markdown кнопок правки нет');
    });
    t.clean();
  });

  it('ссылки документа: внешняя - в открытие адреса, файл - во вкладку (viewer.open), с переходом к строке', async () => {
    using r = repo();
    await using t = await rig({ os: { shell: { openPath: async () => undefined, openExternal: async () => undefined } } });
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      await openDoc(m, r.write('docs/a.md', 'x'));
      const other = r.write('src/main.ts', 'a\nb\nc\n');
      const { options } = m.md.rendered[0]!;
      options.onLink({ kind: 'web', url: 'https://example.com/a' });
      options.onLink({ kind: 'file', path: other, line: 2 });
      await untilDom(() => m.code.made[0]?.shown, 'файл открыт ссылкой');
      assert.deepEqual(m.ui.commands.find((c) => c.name === 'viewer.open-url')?.args, ['https://example.com/a']);
      assert.deepEqual(m.ui.commands.find((c) => c.name === 'viewer.open')?.args, [{ path: other, line: 2 }]);
      await untilDom(() => m.code.made[0]?.reveals.includes(2), 'строка');
      // Файл вне workspace ссылкой не открывается: отказ шлюза показан строкой ошибки.
      options.onLink({ kind: 'file', path: '/etc/hosts' });
      await untilDom(() => !m.root.find('error').hidden, 'ошибка');
    });
  });

  it('изменённый против HEAD файл: «Сравнение» показывает сравнение, «Документ» возвращает документ', async () => {
    using r = repo();
    await using t = await rig();
    const file = r.write('a.md', 'было\n');
    r.git('add', '.');
    r.git('commit', '-m', 'a');
    writeFileSync(file, 'стало\n');
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      await openDoc(m, file);
      button(m, 'diff').click();
      await untilDom(() => m.code.made[0]?.shown, 'сравнение');
      assert.deepEqual(m.code.made[0]?.shown, { content: 'стало\n', head: 'было\n' });
      assert.equal(button(m, 'diff').textContent, 'Документ');
      button(m, 'diff').click();
      await untilDom(() => m.md.rendered.length >= 2, 'документ снова');
      assert.equal(m.md.rendered.at(-1)?.source, 'стало\n');
    });
  });
});

describe('Markdown: правка и сохранение (FR-16003)', () => {
  it('«Править» открывает исходник; набор помечает «не сохранено» (метка, кнопка, точка на вкладке, число для edits:unsaved); «Сохранить» пишет файл', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const file = r.write('a.md', '# Один\n');
      await openDoc(m, file);
      const editor = await startEdit(m);
      assert.equal(editor.options.language, 'markdown');
      assert.equal(editor.options.text, '# Один\n');
      assert.equal(button(m, 'save').hasAttribute('disabled'), true, 'нечего сохранять');
      editor.type('# Два\n');
      await untilDom(() => unsavedReports(m).at(-1) === 1, 'число 1');
      assert.equal(button(m, 'save').hasAttribute('disabled'), false);
      assert.equal(m.root.byClass('file-unsaved')[0]?.hidden, false);
      assert.match(tabLabel(m), /a\.md ●/);
      assert.equal(readFileSync(file, 'utf8'), '# Один\n', 'до сохранения диск цел');
      button(m, 'save').click();
      await untilDom(() => unsavedReports(m).at(-1) === 0, 'число 0');
      assert.equal(readFileSync(file, 'utf8'), '# Два\n');
      assert.equal(tabLabel(m), 'a.md');
      assert.equal(m.root.byClass('file-unsaved')[0]?.hidden, true);
    });
    t.clean();
  });

  it('Ctrl/Cmd+S в редакторе сохраняет; возврат к исходному тексту снимает «не сохранено»', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const file = r.write('a.md', 'a\n');
      await openDoc(m, file);
      const editor = await startEdit(m, 'b\n');
      editor.type('a\n');
      await untilDom(() => unsavedReports(m).at(-1) === 0 && unsavedReports(m).includes(1), 'набрал и вернул');
      editor.type('c\n');
      editor.press();
      await untilDom(() => readFileSync(file, 'utf8') === 'c\n', 'сохранено сочетанием');
    });
  });

  it('«Готово» после сохранения возвращает документ с новым текстом; с несохранённой правкой спрашивает, выйти ли', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const file = r.write('a.md', 'a\n');
      await openDoc(m, file);
      const editor = await startEdit(m, 'b\n');
      button(m, 'done').click();
      const ask = await dialogOf(t, /Выйти из правки/);
      assert.deepEqual(buttonsOf(ask), ['keep', 'discard']);
      t.kernel.answerDialog(ask.id, 'keep');
      await new Promise((r2) => setTimeout(r2, 50));
      assert.equal(editor.disposed, false, 'правка продолжается');
      button(m, 'done').click();
      t.kernel.answerDialog((await dialogOf(t, /Выйти из правки/)).id, undefined);
      await new Promise((r2) => setTimeout(r2, 50));
      assert.equal(editor.disposed, false, 'Escape - не выход');
      button(m, 'done').click();
      t.kernel.answerDialog((await dialogOf(t, /Выйти из правки/)).id, 'discard');
      await untilDom(() => editor.disposed, 'редактор закрыт');
      await untilDom(() => m.md.rendered.length >= 2, 'документ');
      assert.equal(m.md.rendered.at(-1)?.source, 'a\n', 'правка отброшена');
      assert.equal(readFileSync(file, 'utf8'), 'a\n');
    });
  });

  it('переход к строке из поиска открывает исходник на этой строке; BOM файла не теряется при сохранении', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const file = r.write('a.md', '﻿# a\nb\nc\n');
      await m.open(file, 3);
      const editor = await untilDom(() => m.md.text.made.at(-1), 'исходник на строке');
      await untilDom(() => editor.reveals.includes(3), 'строка 3');
      editor.type('# a\nb\nc!\n');
      button(m, 'save').click();
      await untilDom(() => readFileSync(file, 'utf8').includes('c!'), 'сохранено');
      assert.equal(readFileSync(file, 'utf8').startsWith('﻿'), true, 'BOM сохранён');
    });
  });
});

describe('Markdown: конфликт с диском (FR-16005)', () => {
  it('диск изменился после начала правки: вопрос; «Отмена» не пишет и правку оставляет; «Перезаписать» пишет', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const file = r.write('a.md', 'было\n');
      await openDoc(m, file);
      const editor = await startEdit(m, 'моя правка\n');
      writeFileSync(file, 'сессия дописала\n');
      button(m, 'save').click();
      const ask = await dialogOf(t, /изменён на диске/);
      assert.deepEqual(buttonsOf(ask), ['cancel', 'reload', 'overwrite']);
      t.kernel.answerDialog(ask.id, 'cancel');
      await new Promise((r2) => setTimeout(r2, 100));
      assert.equal(readFileSync(file, 'utf8'), 'сессия дописала\n', 'без согласия не перезаписан');
      assert.equal(editor.value, 'моя правка\n');
      assert.equal(button(m, 'save').hasAttribute('disabled'), false, 'правка по-прежнему не сохранена');
      button(m, 'save').click();
      t.kernel.answerDialog((await dialogOf(t, /изменён на диске/)).id, undefined);
      await new Promise((r2) => setTimeout(r2, 100));
      assert.equal(readFileSync(file, 'utf8'), 'сессия дописала\n', 'Escape - тоже отказ');
      button(m, 'save').click();
      t.kernel.answerDialog((await dialogOf(t, /изменён на диске/)).id, 'overwrite');
      await untilDom(() => readFileSync(file, 'utf8') === 'моя правка\n', 'перезаписано с согласия');
      await untilDom(() => unsavedReports(m).at(-1) === 0, 'правка сохранена');
    });
    t.clean();
  });

  it('«Загрузить с диска»: редактор получает версию диска, правка снята, файл не тронут', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const file = r.write('a.md', 'было\n');
      await openDoc(m, file);
      const editor = await startEdit(m, 'моя правка\n');
      writeFileSync(file, 'версия диска\n');
      button(m, 'save').click();
      t.kernel.answerDialog((await dialogOf(t, /изменён на диске/)).id, 'reload');
      await untilDom(() => editor.value === 'версия диска\n', 'перечитано');
      await untilDom(() => unsavedReports(m).at(-1) === 0, 'не сохранено снято');
      assert.equal(readFileSync(file, 'utf8'), 'версия диска\n');
    });
  });

  it('файл изменился снаружи, пока правки нет: показ вкладки перечитывает диск; при правке без набора редактор обновляется, с набором - остаётся', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const file = r.write('a.md', 'один\n');
      await openDoc(m, file);
      writeFileSync(file, 'два\n');
      m.ui.setVisible(false);
      m.ui.setVisible(true);
      await untilDom(() => m.md.rendered.at(-1)?.source === 'два\n', 'документ обновлён');
      const editor = await startEdit(m);
      writeFileSync(file, 'три\n');
      m.ui.setVisible(true);
      await untilDom(() => editor.value === 'три\n', 'редактор без набора обновлён');
      editor.type('моё\n');
      writeFileSync(file, 'четыре\n');
      m.ui.setVisible(true);
      await new Promise((r2) => setTimeout(r2, 150));
      assert.equal(editor.value, 'моё\n', 'набранное не затёрто');
    });
  });
});

describe('Markdown: закрытие вкладки с несохранённой правкой (FR-16006)', () => {
  it('«Закрыть» с правкой: вопрос; «Отмена» - вкладка на месте; «Не сохранять» - закрыта, файл цел; «Сохранить» - записана и закрыта', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const file = r.write('a.md', 'a\n');
      await openDoc(m, file);
      await startEdit(m, 'b\n');
      m.root.find('close').click();
      const ask = await dialogOf(t, /несохранённая правка/);
      assert.deepEqual(buttonsOf(ask), ['cancel', 'discard', 'save']);
      t.kernel.answerDialog(ask.id, 'cancel');
      await new Promise((r2) => setTimeout(r2, 100));
      assert.equal(t.kernel.documents.length, 1, 'вкладка не закрыта');
      m.root.find('close').click();
      t.kernel.answerDialog((await dialogOf(t, /несохранённая правка/)).id, 'save');
      await untilDom(() => t.kernel.documents.length === 0, 'вкладка закрыта после сохранения');
      assert.equal(readFileSync(file, 'utf8'), 'b\n');
      assert.equal(t.kernel.window.dialog, undefined, 'второго вопроса нет');
      // «Не сохранять».
      await openDoc(m, file);
      await startEdit(m, 'c\n');
      m.root.find('close').click();
      t.kernel.answerDialog((await dialogOf(t, /несохранённая правка/)).id, 'discard');
      await untilDom(() => t.kernel.documents.length === 0, 'закрыта без сохранения');
      assert.equal(readFileSync(file, 'utf8'), 'b\n');
      assert.equal(t.kernel.window.dialog, undefined);
      await untilDom(() => unsavedReports(m).at(-1) === 0, 'число 0');
    });
    t.clean();
  });

  it('вкладку закрыл не вид (человек из окна): вопрос задаётся после закрытия; «Сохранить» пишет, «Отбросить» нет; число несохранённых держится до ответа', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const file = r.write('a.md', 'a\n');
      const doc = await openDoc(m, file);
      await startEdit(m, 'b\n');
      await t.run('viewer.close-tab', doc);
      const ask = await dialogOf(t, /несохранённая правка/);
      assert.deepEqual(buttonsOf(ask), ['discard', 'save']);
      assert.equal(unsavedReports(m).at(-1), 1, 'правка ещё считается');
      t.kernel.answerDialog(ask.id, 'save');
      await untilDom(() => readFileSync(file, 'utf8') === 'b\n', 'сохранено');
      await untilDom(() => unsavedReports(m).at(-1) === 0, 'число 0');
      const doc2 = await openDoc(m, file);
      await startEdit(m, 'в\n');
      await t.run('viewer.close-tab', doc2);
      t.kernel.answerDialog((await dialogOf(t, /несохранённая правка/)).id, 'discard');
      await untilDom(() => unsavedReports(m).at(-1) === 0, 'число 0 после отказа');
      assert.equal(readFileSync(file, 'utf8'), 'b\n');
    });
  });

  it('число несохранённых уходит ядру (edits:unsaved, ctx.window.setUnsaved); ноль снимает; плохое число - 0; выгрузка снимает, возврат плагина просит вид сообщить заново', async () => {
    using r = repo();
    await using t = await rig();
    assert.equal(await t.run('viewer.unsaved', 2), 2);
    assert.deepEqual(t.kernel.unsaved, [{ pluginId: 'viewer', count: 2 }]);
    assert.equal(await t.run('viewer.unsaved', 0), 0);
    assert.deepEqual(t.kernel.unsaved, []);
    assert.equal(await t.run('viewer.unsaved', 3), 3);
    assert.equal(await t.run('viewer.unsaved', -5), 0);
    assert.deepEqual(t.kernel.unsaved, [], 'плохое число считается нулём');
    assert.equal(await t.run('viewer.unsaved', 1.5), 0);
    await assert.rejects(t.run('viewer.unsaved', 'два'));
    await t.run('viewer.unsaved', 4);
    await t.kernel.disable('viewer');
    assert.deepEqual(t.kernel.unsaved, [], 'выгрузка плагина снимает счёт');
    t.sent.length = 0;
    await t.kernel.enable('viewer');
    await until('просьба сообщить заново', () => t.sent.some((m) => (m as { type?: string }).type === 'resync'));
    void r;
  });

  it('вид, получив просьбу сообщить заново (плагин перезапущен), повторяет число несохранённого', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      await openDoc(m, r.write('a.md', 'a'));
      await startEdit(m, 'b');
      await untilDom(() => unsavedReports(m).at(-1) === 1, 'число 1');
      await untilDom(() => t.kernel.unsaved.length === 1, 'ядро знает');
      await t.kernel.disable('viewer');
      assert.deepEqual(t.kernel.unsaved, []);
      await t.kernel.enable('viewer');
      await untilDom(() => t.kernel.unsaved.length === 1 && t.kernel.unsaved[0]?.count === 1, 'число сообщено заново');
    });
  });
});

describe('сценарий S20: Markdown от открытия до закрытия окна', () => {
  it('открыть документ, править, получить конфликт, согласиться, сохранить, снова править и закрыть вкладку без потери', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const file = r.write('README.md', '# Проект\n\nТекст.\n');
      await openDoc(m, file);
      const editor = await startEdit(m, '# Проект\n\nТекст правки.\n');
      writeFileSync(file, '# Проект\n\nТекст сессии.\n');
      button(m, 'save').click();
      t.kernel.answerDialog((await dialogOf(t, /изменён на диске/)).id, 'overwrite');
      await untilDom(() => readFileSync(file, 'utf8') === '# Проект\n\nТекст правки.\n', 'записано с согласия');
      await untilDom(() => unsavedReports(m).at(-1) === 0, 'ответ записи получен, правка сохранена');
      button(m, 'done').click();
      await untilDom(() => editor.disposed && m.md.rendered.length >= 2, 'снова документ');
      assert.equal(m.md.rendered.at(-1)?.source, '# Проект\n\nТекст правки.\n');
      await startEdit(m, 'не дописано');
      m.root.find('close').click();
      const ask = await dialogOf(t, /несохранённая правка/);
      t.kernel.answerDialog(ask.id, 'cancel');
      await new Promise((r2) => setTimeout(r2, 100));
      assert.equal(t.kernel.documents.length, 1);
      assert.equal(unsavedReports(m).at(-1), 1);
      // Закрытие окна: ядро знает о правке и приложение спрашивает (вопрос приложения - настоящий `LossGuard`); «Отмена» оставляет окно.
      await untilDom(() => t.kernel.unsaved.length === 1, 'ядро получило число');
      assert.deepEqual(t.kernel.unsaved, [{ pluginId: 'viewer', count: 1 }]);
      const guard = await lossGuard(t);
      if (guard === undefined) return;
      assert.equal(guard.guard.pending, true, 'окно есть о чём спросить');
      assert.equal(await guard.guard.confirm({ action: 'Закрыть' }, guard.answer('Отмена')), false, 'отмена: окно не закрыто');
      assert.match(guard.asked[0]?.message ?? '', /Файлов с несохранённой правкой: 1/);
      assert.equal(readFileSync(file, 'utf8'), '# Проект\n\nТекст правки.\n', 'файл цел');
      assert.deepEqual(t.kernel.unsaved, [{ pluginId: 'viewer', count: 1 }], 'правка ещё считается');
      // Сохранение снимает вопрос: окно закрывается без него.
      button(m, 'save').click();
      await untilDom(() => t.kernel.unsaved.length === 0, 'после сохранения число 0');
      assert.equal(guard.guard.pending, false);
      assert.equal(await guard.guard.confirm({ action: 'Закрыть' }, guard.answer('Закрыть')), true);
      assert.equal(guard.asked.length, 1, 'второй вопрос не задавался');
    });
    t.clean();
  });

  it('закрытие окна с правкой: «Закрыть» разрешает, число по правке в вопросе, а без правки вопроса нет', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const guard = await lossGuard(t);
      if (guard === undefined) return;
      assert.equal(guard.guard.pending, false, 'без правки вопроса нет');
      await openDoc(m, r.write('a.md', 'a\n'));
      await startEdit(m, 'b\n');
      await untilDom(() => t.kernel.unsaved.length === 1, 'число передано');
      assert.equal(await guard.guard.confirm({ action: 'Закрыть' }, guard.answer('Закрыть')), true);
      assert.equal(guard.asked.length, 1);
      assert.equal(guard.asked[0]?.action, 'Закрыть');
    });
  });
});
