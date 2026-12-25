// Окно поиска (вид `search`) на настоящем ядре с настоящими `search`, `git`, `projects` и подменённым DOM (test/dom.ts): режимы, переключатели, клавиатура, выбор, гонка устаревшего ответа,
// память вида. Утверждения search-dialog ai-cyborg (FR-13001..13004, 13009), которые тестами ai-cyborg не покрыты, проверены здесь. Настоящий фрейм, CSP и элементы cy-* проверяет окно приложения.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Disposable } from '@cyborg-harness/contracts';
import { TYPING_PAUSE_MS } from '../ui/search.ts';
import { FakeElement, until as untilDom, withDocument } from './dom.ts';
import { asRoot, openSearch, repo, rig, type Opened, type Rig } from './kit.ts';

const BASE = { 'a.txt': 'alpha\nbeta changed\ngamma\n', 'sub/Main.ts': 'export const needle = 1;\n', 'docs/readme.md': 'needle in docs\n' };

async function show(t: Rig, item: 'files' | 'text' | 'changes', state?: unknown): Promise<{ root: FakeElement; opened: Opened; view: Disposable; type(text: string): void; rows(): FakeElement[]; status(): string }> {
  const { mount } = await import('../ui/search.ts');
  const opened = await openSearch(t, item, state);
  const root = new FakeElement('div');
  root.mounted = true;
  const view = mount(asRoot(root), opened.ctx);
  const field = root.find('query');
  return {
    root,
    opened,
    view,
    type(text) {
      field.value = text;
      field.fire('input');
    },
    rows: () => root.find('results').querySelectorAll('[role="option"]'),
    status: () => root.find('status').textContent,
  };
}

const until = <T>(what: string, read: () => T | undefined | false) => untilDom(read, what);

describe('окно поиска: вид', () => {
  it('FR-13001 / S9: пункт меню открывает окно в своём режиме, фокус в поле; без выбранного проекта пункты недоступны', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    await withDocument(async () => {
      const w = await show(t, 'text');
      assert.equal(w.opened.data.mode, 'text');
      assert.equal(t.kernel.window.modal?.title, 'Поиск в файлах');
      assert.equal(w.root.find('modes').selected, 'text');
      assert.equal(w.root.find('query').focused > 0, true, 'фокус в поле запроса');
      assert.equal(w.status(), 'Введите запрос');
      w.view.dispose();
      t.kernel.closeModal('search', 'search', undefined);
      await w.opened.done;
    });
    await t.kernel.run('projects.select', '');
    await t.kernel.refreshMenus();
    for (const id of ['files', 'text', 'changes']) {
      assert.equal(t.kernel.menus.find((m) => m.pluginId === 'search' && m.id === id)?.enabled, false, id);
      await assert.rejects(t.kernel.runMenuItem('search', id), { code: 'Unavailable' });
    }
  });

  it('FR-13002: поиск файла по части имени без учёта регистра, совпадение подсвечено, подпись «Найдено N», Enter открывает файл в просмотре', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    await withDocument(async () => {
      const w = await show(t, 'files');
      await until('подпись «Файлов»', () => /^Файлов: \d+\. Введите часть имени$/.test(w.status()));
      w.type('MAIN');
      await until('найден Main.ts', () => w.rows().length === 1);
      const row = w.rows()[0] as FakeElement;
      assert.equal(row.title, `${r.dir}/sub/Main.ts`);
      assert.deepEqual(row.byClass('name')[0]?.children.map((c) => `${c.tagName}:${c.textContent}`), ['#TEXT:', 'MARK:Main', '#TEXT:.ts']);
      assert.equal(row.byClass('dir')[0]?.textContent, `${w.opened.data.roots[0]?.label ?? ''} / sub`, 'корней несколько: к каталогу добавлено имя корня');
      assert.equal(w.status(), 'Найдено 1');
      assert.equal(row.getAttribute('aria-selected'), 'true');
      assert.equal(w.root.find('query').getAttribute('aria-activedescendant'), 'hit-0');
      w.root.find('query').fire('keydown', { key: 'Enter' });
      await w.opened.done;
      assert.deepEqual(w.opened.closed, [{ path: `${r.dir}/sub/Main.ts` }]);
      assert.deepEqual(t.viewer.opened, [{ path: `${r.dir}/sub/Main.ts` }]);
      w.view.dispose();
    });
  });

  it('FR-13004: стрелки идут по списку по кругу, Enter выбирает активный, клик по строке - её', async () => {
    using r = repo({ files: { 'zz1.txt': '', 'zz2.txt': '', 'zz3.txt': '' } });
    await using t = await rig({ repos: [r.dir] });
    await withDocument(async () => {
      const w = await show(t, 'files');
      w.type('zz');
      await until('три файла', () => w.rows().length === 3);
      const field = w.root.find('query');
      const active = () => w.rows().findIndex((row) => row.getAttribute('aria-selected') === 'true');
      assert.equal(active(), 0);
      field.fire('keydown', { key: 'ArrowDown' });
      field.fire('keydown', { key: 'ArrowDown' });
      assert.equal(active(), 2);
      field.fire('keydown', { key: 'ArrowDown' });
      assert.equal(active(), 0, 'по кругу');
      field.fire('keydown', { key: 'ArrowUp' });
      assert.equal(active(), 2);
      assert.equal(field.getAttribute('aria-activedescendant'), 'hit-2');
      assert.equal(field.fire('keydown', { key: 'ArrowDown', metaKey: true }).prevented, false, 'с модификатором клавиша не для списка');
      w.rows()[1]?.fire('click');
      await w.opened.done;
      assert.deepEqual(w.opened.closed, [{ path: `${r.dir}/zz2.txt` }]);
      w.view.dispose();
    });
  });

  it('FR-13006 / FR-13009 / S9: поиск по содержимому идёт после паузы набора, строка с подсветкой и «файл:строка», Enter открывает файл на строке', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    await withDocument(async () => {
      const w = await show(t, 'text');
      w.type('needle');

      assert.equal(t.calls().filter((c) => c.args.includes(' grep ')).length, 0, 'до паузы запроса нет');
      await until('найдено 2', () => w.status() === 'Найдено 2');
      assert.equal(w.opened.commands.filter((c) => c.name === 'search.text').length, w.opened.data.roots.length, 'один запрос на корень, после паузы набора');
      const rows = w.rows();
      const row = rows.find((x) => x.title.endsWith('sub/Main.ts:1')) as FakeElement;
      assert.ok(row, rows.map((x) => x.title).join(', '));
      assert.equal(row.byClass('text')[0]?.children[1]?.textContent, 'needle');
      assert.match(row.byClass('dir')[0]?.text ?? '', /sub\/Main\.ts:1$/);
      row.fire('click');
      await w.opened.done;
      assert.deepEqual(t.viewer.opened, [{ path: `${r.dir}/sub/Main.ts`, line: 1 }]);
      w.view.dispose();
    });
  });

  it('FR-13007: в изменениях знак + или -, удалённая строка находится', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('a.txt', 'alpha\nbeta replaced\ngamma\n');
    await withDocument(async () => {
      const w = await show(t, 'changes');
      w.type('beta');
      await until('найдено 2', () => w.status().startsWith('Найдено 2'));
      assert.match(w.status(), /Не git-репозиторий$/, 'каталог набора - не репозиторий: причина дописана к подписи, а не заменяет результаты');
      assert.deepEqual(w.rows().map((x) => x.byClass('sign')[0]?.textContent).toSorted(), ['+', '-']);
      assert.ok(w.rows().some((x) => x.byClass('sign')[0]?.classList.contains('removed')));
      w.view.dispose();
      t.kernel.closeModal('search', 'search', undefined);
      await w.opened.done;
    });
  });

  it('FR-13003: переключатели регистра, слова и выражения меняют результат; негодное выражение - причина и aria-invalid; режим и переключатели запоминаются в памяти вида', async () => {
    using r = repo({ files: { 'Data.txt': '', 'data.xml': '', 'main.ts': '' } });
    await using t = await rig({ repos: [r.dir] });
    await withDocument(async () => {
      const w = await show(t, 'files');
      w.type('data');
      await until('два файла', () => w.rows().length === 2);
      w.root.find('case').fire('click');
      await until('один файл с учётом регистра', () => w.rows().length === 1);
      assert.equal(w.root.find('case').getAttribute('aria-pressed'), 'true');
      w.root.find('case').fire('click');
      w.root.find('regex').fire('click');
      w.type('(');
      await until('причина', () => /^Выражение не разобрано: /.test(w.status()));
      assert.equal(w.root.find('query').getAttribute('aria-invalid'), 'true');
      assert.equal(w.rows().length, 0);
      w.type('^d.*\\.xml$');
      await until('выражение сработало', () => w.rows().length === 1);
      assert.equal(w.root.find('query').getAttribute('aria-invalid'), null);
      w.root.find('modes').fire('cy-select', { detail: { id: 'text' } });
      const last = w.opened.saved.at(-1) as Record<string, unknown>;
      assert.deepEqual(last, { mode: 'text', regex: true, caseSensitive: false, wholeWord: false });
      w.view.dispose();
      t.kernel.closeModal('search', 'search', undefined);
      await w.opened.done;
    });
  });

  it('память вида: сохранённые переключатели восстановлены; режим из меню главнее сохранённого', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    await withDocument(async () => {
      const w = await show(t, 'changes', { mode: 'text', regex: true, caseSensitive: true, wholeWord: false });
      assert.equal(w.root.find('modes').selected, 'changes');
      assert.equal(w.root.find('regex').getAttribute('aria-pressed'), 'true');
      assert.equal(w.root.find('case').getAttribute('aria-pressed'), 'true');
      assert.equal(w.root.find('word').getAttribute('aria-pressed'), 'false');
      w.view.dispose();
      t.kernel.closeModal('search', 'search', undefined);
      await w.opened.done;
    });
  });

  it('FR-13001 (HA-1302): повторный вызов при открытом окне берёт вид пункта, ставит фокус в поле и выделяет набранное; второго окна нет', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    await withDocument(async () => {
      const w = await show(t, 'files');
      const field = w.root.find('query');
      w.type('main');
      await until('найден', () => w.rows().length === 1);
      const before = field.focused;
      await t.kernel.runMenuItem('search', 'files');
      await until('выделено', () => field.selections === 1);
      assert.equal(field.focused, before + 1);
      assert.equal(w.rows().length, 1, 'тот же вид: результаты на месте');
      await t.kernel.runMenuItem('search', 'text');
      await until('вид пункта', () => field.selections === 2);
      assert.equal(w.root.find('modes').selected, 'text');
      assert.equal(field.value, 'main');
      assert.equal((await t.stats()).opened, 1);
      w.view.dispose();
      t.kernel.closeModal('search', 'search', undefined);
      await w.opened.done;
    });
  });

  it('FR-13004 (HA-1308): поле - combobox со списком в aria-controls и подписью по виду', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    await withDocument(async () => {
      const w = await show(t, 'files');
      const field = w.root.find('query');
      assert.equal(field.tagName, 'INPUT');
      assert.equal(field.getAttribute('role'), 'combobox');
      assert.equal(field.getAttribute('aria-expanded'), 'true');
      assert.equal(field.getAttribute('aria-controls'), w.root.find('results').id);
      assert.equal(w.root.find('results').getAttribute('role'), 'listbox');
      assert.equal(field.getAttribute('aria-label'), 'Часть имени файла');
      w.root.find('modes').fire('cy-select', { detail: { id: 'text' } });
      assert.equal(field.getAttribute('aria-label'), 'Текст в файлах');
      w.view.dispose();
      t.kernel.closeModal('search', 'search', undefined);
      await w.opened.done;
    });
  });

  it('запрос живёт между окнами: следующее окно открывается с прежним запросом', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    await withDocument(async () => {
      const first = await show(t, 'files');
      await until('список загружен', () => /^Файлов/.test(first.status()));
      first.type('main');
      await until('найден', () => first.rows().length === 1);
      first.view.dispose();
      t.kernel.closeModal('search', 'search', undefined);
      await first.opened.done;
      const second = await show(t, 'files');
      assert.equal(second.root.find('query').value, 'main');
      second.view.dispose();
      t.kernel.closeModal('search', 'search', undefined);
      await second.opened.done;
    });
  });

  it('устаревший ответ не рисуется: быстрая смена режима и запроса показывает ответ последнего запроса', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir], slow: ['grep'] });
    await withDocument(async () => {
      const w = await show(t, 'text');
      w.type('needle');
      await new Promise((resolve) => setTimeout(resolve, TYPING_PAUSE_MS + 80));
      assert.equal(w.status(), 'Поиск…');
      // Пока git grep ждёт, человек переключается на файлы: ответ вытесненного запроса не должен перерисовать список.
      w.root.find('modes').fire('cy-select', { detail: { id: 'files' } });
      await until('список файлов', () => w.status() === 'Нет совпадений');
      w.type('main');
      await until('найден Main.ts', () => w.rows().length === 1);
      assert.equal(w.rows()[0]?.title, `${r.dir}/sub/Main.ts`);
      w.view.dispose();
      t.kernel.closeModal('search', 'search', undefined);
      await w.opened.done;
      await untilDom(() => t.pids().length > 0 && t.pids().every((pid) => { try { process.kill(pid, 0); return false; } catch { return true; } }), 'git grep завершён с закрытием окна');
    });
  });

  it('нет корней: подпись «Нет проекта с репозиториями», запросов нет', async () => {
    await using t = await rig();
    await withDocument(async () => {
      const { mount } = await import('../ui/search.ts');
      const commands: unknown[] = [];
      const ctx = { commands: { run: async (...a: unknown[]) => void commands.push(a) }, state: { value: undefined, set: async () => undefined }, channel: { onMessage: () => ({ dispose() {} }) }, modal: { data: { ticket: 1, mode: 'text', roots: [], query: '' }, close: async () => undefined } };
      const root = new FakeElement('div');
      const view = mount(asRoot(root), ctx as never);
      assert.equal(root.find('status').textContent, 'Нет проекта с репозиториями');
      root.find('query').value = 'x';
      root.find('query').fire('input');
      await new Promise((resolve) => setTimeout(resolve, TYPING_PAUSE_MS + 50));
      assert.deepEqual(commands, []);
      view.dispose();
      void t;
    });
  });
});
