// Жесты, сочетания и меню строки дерева (фича 22). Перенос утверждений `test/tree-actions.test.ts` и подписей `test/action-menu.test.ts` ai-cyborg:
// набор записей задаётся готовым (слои накладывает поставщик `cyborg.tree-actions`, владение сочетанием полосы - тоже он: чужое сочетание в запись дерева не попадает).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applicable, BUILTIN_ITEMS, BUILTIN_LABELS, menuEntries, pasteText, type MenuEntry, type RowRef, type ScopeContext, type TreeActionItem } from '../actions.ts';
import { bindTreeActions, clickKind, decideClick, decideKey, type KeyLike, type TreeActionsDeps } from '../ui/tree-actions.ts';
import { rowKey } from '../ui/tree-keys.ts';
import { FakeElement } from './dom.ts';

const rec = (label: string, extra: Partial<TreeActionItem> = {}): TreeActionItem => ({ label, kind: 'agent', applies: 'any', ...extra });
/** Набор встроенных с переназначенными жестами или сочетаниями и свои записи после них. */
const set = (...own: TreeActionItem[]): TreeActionItem[] => [...BUILTIN_ITEMS.map((b) => own.find((o) => o.label === b.label) ?? b), ...own.filter((o) => o.kind !== 'builtin')];
const builtin = (label: string, extra: Partial<TreeActionItem>): TreeActionItem => ({ ...(BUILTIN_ITEMS.find((b) => b.label === label) as TreeActionItem), ...extra });
const fileRow = (name: string) => ({ kind: 'file' as const, name });
const key = (init: Partial<KeyLike>): KeyLike => ({ key: '', code: '', repeat: false, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...init });
const mouse = (button: number, mods: Partial<{ shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }> = {}) => ({ button, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...mods });
const tick = () => new Promise((r) => setTimeout(r, 5));

describe('clickKind и decideClick: жесты (FR-22006)', () => {
  it('два модификатора и модификатор вне перечня - простой клик той же кнопкой; Shift+Ctrl+правый открывает меню, а не копирует путь', () => {
    assert.deepEqual(clickKind(mouse(2, { shiftKey: true, ctrlKey: true }), false), { plain: 'right' });
    assert.deepEqual(clickKind(mouse(0, { altKey: true, shiftKey: true }), false), { plain: 'left' });
    assert.deepEqual(clickKind(mouse(0, { metaKey: true }), false), { plain: 'left' }, 'Meta на Linux - вне перечня');
    assert.deepEqual(decideClick(clickKind(mouse(2, { shiftKey: true, ctrlKey: true }), false), fileRow('a.ts'), BUILTIN_ITEMS), { menu: true });
    const middle = [rec('Средний', { gesture: 'middle' })];
    assert.deepEqual(decideClick(clickKind(mouse(1, { shiftKey: true, altKey: true }), false), fileRow('a.ts'), middle), { run: 'Средний' });
    assert.deepEqual(decideClick(clickKind(mouse(1, { shiftKey: true }), false), fileRow('a.ts'), middle), { run: 'Средний' });
    assert.deepEqual(clickKind(mouse(0, { shiftKey: true }), false), { gesture: 'shift+left' });
    assert.deepEqual(clickKind(mouse(1), false), { gesture: 'middle' });
  });

  it('на macOS Ctrl и левый клик - системный правый клик (меню), Cmd - модификатор жеста ctrl', () => {
    assert.deepEqual(clickKind(mouse(0, { ctrlKey: true }), true), { plain: 'right' });
    assert.deepEqual(decideClick(clickKind(mouse(0, { ctrlKey: true }), true), fileRow('a.ts'), [rec('Ctrl', { gesture: 'ctrl+left' })]), { menu: true });
    assert.deepEqual(clickKind(mouse(0, { metaKey: true }), true), { gesture: 'ctrl+left' });
    assert.deepEqual(decideClick(clickKind(mouse(0, { metaKey: true }), true), fileRow('a.ts'), [rec('Ctrl', { gesture: 'ctrl+left' })]), { run: 'Ctrl' });
    assert.deepEqual(clickKind(mouse(0, { ctrlKey: true }), false), { gesture: 'ctrl+left' }, 'на Linux Ctrl - модификатор жеста');
  });

  it('ST-22002 AC-1..4: назначенный жест запускает, неназначенный - простой клик, маска отсекает', () => {
    assert.deepEqual(decideClick(clickKind(mouse(0, { altKey: true }), false), fileRow('a.ts'), [rec('Альт', { gesture: 'alt+left' })]), { run: 'Альт' });
    assert.deepEqual(decideClick(clickKind(mouse(0, { altKey: true }), false), fileRow('a.ts'), BUILTIN_ITEMS), { default: true });
    assert.deepEqual(decideClick(clickKind(mouse(0, { altKey: true }), false), { kind: 'dir', name: 'src' }, BUILTIN_ITEMS), { default: true });
    assert.deepEqual(decideClick({ gesture: 'middle' }, fileRow('a.ts'), [rec('Ср', { gesture: 'middle' })]), { run: 'Ср' });
    assert.deepEqual(decideClick({ gesture: 'alt+right' }, fileRow('a.ts'), BUILTIN_ITEMS), { menu: true });
    assert.deepEqual(decideClick({ gesture: 'middle' }, fileRow('a.ts'), BUILTIN_ITEMS), { default: true });
    const masked = [rec('Тест', { gesture: 'alt+left', mask: '*.test.ts' })];
    assert.deepEqual(decideClick({ gesture: 'alt+left' }, fileRow('a.ts'), masked), { default: true });
    assert.deepEqual(decideClick({ gesture: 'alt+left' }, fileRow('a.test.ts'), masked), { run: 'Тест' });
    assert.deepEqual(decideClick({ gesture: 'alt+right' }, fileRow('a.ts'), [rec('Тест', { gesture: 'alt+right', mask: '*.test.ts' })]), { menu: true });
  });

  it('«Запустить в терминале» у незапускаемого файла неприменим - жест как простой клик', () => {
    const items = [builtin(BUILTIN_LABELS.run, { gesture: 'alt+left' })];
    assert.deepEqual(decideClick({ gesture: 'alt+left' }, fileRow('x.sh'), items, true), { run: BUILTIN_LABELS.run });
    assert.deepEqual(decideClick({ gesture: 'alt+left' }, fileRow('x.sh'), items, false), { default: true });
  });
});

describe('decideKey: сочетания строки (FR-22007)', () => {
  const altT = key({ key: 't', code: 'KeyT', altKey: true });
  it('ST-22002 AC-9, AC-11: сочетание применимой записи запускает; неприменимая и удержание - клавиша дальше', () => {
    assert.deepEqual(decideKey(altT, fileRow('a.ts'), [rec('Пункт', { hotkey: 'Alt+T' })], false), { run: 'Пункт' });
    assert.deepEqual(decideKey(altT, fileRow('a.ts'), [rec('Пункт', { hotkey: 'Alt+T', applies: 'dir' })], false), { pass: true });
    assert.deepEqual(decideKey({ ...altT, repeat: true }, fileRow('a.ts'), [rec('Пункт', { hotkey: 'Alt+T' })], false), { pass: true });
    assert.deepEqual(decideKey(altT, fileRow('a.ts'), [rec('Пункт')], false), { pass: true }, 'сочетание занято полосой: поставщик его не отдаёт');
  });

  it('ST-22001 AC-4: Shift+F10 и клавиша меню - меню раньше любого сочетания', () => {
    const items = [rec('Кнопка', { hotkey: 'Shift+F10' })];
    assert.deepEqual(decideKey(key({ key: 'F10', code: 'F10', shiftKey: true }), fileRow('a.ts'), items, false), { menu: true });
    assert.deepEqual(decideKey(key({ key: 'ContextMenu', code: 'ContextMenu' }), fileRow('a.ts'), items, false), { menu: true });
    assert.deepEqual(decideKey(key({ key: 'F10', code: 'F10' }), fileRow('a.ts'), items, false), { pass: true });
  });

  it('CmdOrCtrl - Cmd на macOS и Ctrl на Linux; лишний модификатор не совпадает', () => {
    const items = [rec('П', { hotkey: 'CmdOrCtrl+Shift+1' })];
    assert.deepEqual(decideKey(key({ code: 'Digit1', metaKey: true, shiftKey: true }), fileRow('a'), items, true), { run: 'П' });
    assert.deepEqual(decideKey(key({ code: 'Digit1', ctrlKey: true, shiftKey: true }), fileRow('a'), items, false), { run: 'П' });
    assert.deepEqual(decideKey(key({ code: 'Digit1', ctrlKey: true, shiftKey: true, altKey: true }), fileRow('a'), items, false), { pass: true });
  });
});

describe('пункты меню (FR-22005, D-67)', () => {
  it('у корня нет «Удалить»; «Запустить» - только у запускаемого файла; выключенный называет причину; сочетания и жеста в подписи нет', () => {
    const root = menuEntries(BUILTIN_ITEMS, { kind: 'root', name: 'repo' }, {}, false, false);
    assert.equal(root.some((e) => e.label === BUILTIN_LABELS.trash || e.label === BUILTIN_LABELS.run), false);
    const items = [...BUILTIN_ITEMS, rec('Сборка', { kind: 'console', gesture: 'alt+left', hotkey: 'Alt+B' })];
    const entries = menuEntries(items, fileRow('a.sh'), { Сборка: 'в удалённой сессии консольных команд нет' }, true, false);
    const { copyPath, copyRel, paste, open, run, trash } = BUILTIN_LABELS;
    assert.deepEqual(entries.filter((e) => !e.separator).map((e) => e.label), [open, run, trash, copyPath, copyRel, paste, 'Сборка']);
    assert.deepEqual(entries.at(-1), { label: 'Сборка', text: 'Сборка - в удалённой сессии консольных команд нет', enabled: false, hint: 'Alt+B · Alt+левый клик' });
    assert.equal(entries[0]?.text, BUILTIN_LABELS.open);
    assert.deepEqual(menuEntries([], fileRow('a'), {}, false, false), [{ label: null, text: 'Нет действий', enabled: false }]);
  });

  it('группы: действия с файлом, путь, остальное; внутри группы - порядок набора, пустая группа без разделителя', () => {
    const items = [...BUILTIN_ITEMS, rec('Терминал', { kind: 'console' }), rec('Переименовать', { kind: 'console', applies: 'file' })];
    const shape = (row: { kind: 'file' | 'root'; name: string }): (string | null)[] => menuEntries(items, row, {}, true, false).map((e) => (e.separator ? '---' : e.label));
    const { copyPath, copyRel, paste, open, run, trash } = BUILTIN_LABELS;
    assert.deepEqual(shape(fileRow('a.sh') as { kind: 'file'; name: string }), [open, run, 'Переименовать', trash, '---', copyPath, copyRel, paste, '---', 'Терминал']);
    assert.deepEqual(shape({ kind: 'root', name: 'repo' }), [open, '---', copyPath, copyRel, paste, '---', 'Терминал']);
    assert.deepEqual(menuEntries([rec('Только')], fileRow('a.ts'), {}, false, false).map((e) => e.separator), [undefined]);
  });

  it('маска сверяется с именем без учёта регистра, шаблоны через запятую; негодная не подходит ничему', () => {
    assert.equal(applicable(rec('П', { mask: '*.ts, Make?ile' }), fileRow('MAKEFILE')), true);
    assert.equal(applicable(rec('П', { mask: '*.ts' }), fileRow('a.tsx')), false);
    assert.equal(applicable(rec('П', { mask: 'src/*' }), fileRow('src')), false);
  });

  it('путь для вставки - в кавычках оболочки; управляющий символ в имени - не вставляется', () => {
    assert.equal(pasteText('/r/a.ts'), '/r/a.ts ');
    assert.equal(pasteText("/r/a b'c"), `'/r/a b'\\''c' `);
    assert.equal(pasteText('/r/a\nrm'), '');
  });
});

// ---------- привязка к контейнеру ----------

function harness(items: readonly TreeActionItem[], opts: { mac?: boolean; ctx?: ScopeContext; refuse?: string | null; menu?: string | null; alive?: boolean; runnable?: boolean; trash?: string; run?: () => Promise<void> } = {}) {
  const container = new FakeElement('div');
  container.mounted = true;
  const log: string[] = [];
  const menus: (readonly MenuEntry[])[] = [];
  const requests: RowRef[] = [];
  const deps: TreeActionsDeps = {
    mac: opts.mac ?? false,
    items: () => items,
    ctx: () => opts.ctx ?? { sessionId: '7' },
    inspect: async (row) => (requests.push(row), { reasons: {}, runnable: opts.runnable ?? true }),
    menu: async (entries) => (menus.push(entries), log.push('menu'), opts.menu ?? null),
    run: async (label, row) => {
      log.push(`run ${label} ${row.rel}`);
      await opts.run?.();
      return opts.refuse ?? null;
    },
    runnable: async () => opts.runnable ?? true,
    copy: async (text) => void log.push(`copy ${text}`),
    paste: async (path) => void log.push(`paste ${path}`),
    openPath: async (path) => void log.push(`open ${path}`),
    runFile: async (path) => void log.push(`runFile ${path}`),
    trash: async (path) => {
      log.push(`trash ${path}`);
      if (opts.trash) throw new Error(opts.trash);
    },
    say: (text) => void log.push(`say ${text}`),
    rowAlive: () => opts.alive ?? true,
  };
  bindTreeActions(container as unknown as HTMLElement, deps);
  const row = (rel: string, kind: 'file' | 'dir' | 'root' = 'file', extra: Record<string, string> = {}): FakeElement => {
    const el = new FakeElement('div');
    el.className = `row ${kind}`;
    el.setAttribute('role', 'treeitem');
    el.dataset['key'] = rowKey('/r', rel);
    Object.assign(el.dataset, extra);
    // Прежний обработчик строки: простой левый клик открывает файл и раскрывает каталог.
    el.addEventListener('click', () => void log.push(`default ${rel || '.'}`));
    container.append(el);
    return el;
  };
  const fire = (target: FakeElement, type: string, init: Record<string, unknown> = {}) =>
    target.fire(type, { button: 0, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, repeat: false, key: '', code: '', ...init });
  return { log, menus, requests, row, fire, container };
}

describe('bindTreeActions: клик, меню, сочетания на строках', () => {
  it('простой левый клик открывает файл и раскрывает каталог; Shift и правый клик кладут абсолютный путь в буфер, меню не открыто (ST-22001 AC-7)', async () => {
    const h = harness(BUILTIN_ITEMS);
    const f = h.row('src/a b.ts');
    h.fire(f, 'click');
    h.fire(h.row('src', 'dir'), 'click');
    const ev = h.fire(f, 'contextmenu', { button: 2, shiftKey: true });
    await tick();
    assert.equal(ev.prevented, true);
    assert.deepEqual(h.log, ['default src/a b.ts', 'default src', 'copy /r/src/a b.ts']);
  });

  it('ST-22001 AC-5: правый клик по пустому месту под строками - меню нет, и системного меню окна тоже нет', async () => {
    const h = harness(BUILTIN_ITEMS);
    const ev = h.fire(h.container, 'contextmenu', { button: 2 });
    await tick();
    assert.deepEqual(h.log, []);
    assert.equal(ev.prevented, true);
  });

  it('ST-22001 AC-4: Shift+F10 и клавиша меню на строке в фокусе открывают то же меню, что правый клик; contextmenu от той же клавиши второго не открывает', async () => {
    const h = harness(BUILTIN_ITEMS);
    const f = h.row('a.ts');
    h.fire(f, 'contextmenu', { button: 2 });
    h.fire(f, 'keydown', { key: 'F10', code: 'F10', shiftKey: true });
    const ev = h.fire(f, 'keydown', { key: 'ContextMenu', code: 'ContextMenu' });
    await tick();
    h.fire(f, 'contextmenu', { button: 0 });
    await tick();
    assert.equal(h.menus.length, 3);
    assert.equal(new Set(h.requests.map((r) => JSON.stringify(r))).size, 1);
    assert.deepEqual(h.requests[0], { root: '/r', rel: 'a.ts', kind: 'file' });
    assert.equal(ev.prevented, true);
  });

  it('ST-22001 AC-14: дерево обновилось и строки больше нет - отказ «строки больше нет», действие не запущено', async () => {
    const h = harness([rec('Пункт')], { menu: 'Пункт', alive: false });
    h.fire(h.row('a.ts'), 'contextmenu', { button: 2 });
    await tick();
    assert.deepEqual(h.log, ['menu', 'say Пункт: строки больше нет']);
  });

  it('жесты: Alt и левый запускает пункт и файл не открывает; средний - свой пункт; Alt и правый без назначения - меню; маска мимо - простой клик', async () => {
    const h = harness(set(rec('Альт', { gesture: 'alt+left' }), rec('Ср', { gesture: 'middle' }), rec('Тест', { gesture: 'ctrl+left', mask: '*.test.ts' })));
    const f = h.row('a.ts');
    const ev = h.fire(f, 'click', { altKey: true });
    h.fire(f, 'auxclick', { button: 1 });
    h.fire(f, 'contextmenu', { button: 2, altKey: true });
    h.fire(f, 'click', { ctrlKey: true });
    await tick();
    assert.equal(ev.stopped, true);
    assert.deepEqual(h.log, ['run Альт a.ts', 'run Ср a.ts', 'default a.ts', 'menu']);
  });

  it('ST-22002 AC-9, AC-11: сочетание действует на строке в фокусе, вне строки - нет; удержание запускает один раз', async () => {
    const h = harness([rec('Пункт', { hotkey: 'Alt+T', applies: 'dir' })]);
    const miss = h.fire(h.row('a.ts'), 'keydown', { key: 't', code: 'KeyT', altKey: true });
    assert.equal(miss.prevented, false);
    const d = h.row('src', 'dir');
    const ev = h.fire(d, 'keydown', { key: 't', code: 'KeyT', altKey: true });
    h.fire(d, 'keydown', { key: 't', code: 'KeyT', altKey: true, repeat: true });
    const outside = h.fire(h.container, 'keydown', { key: 't', code: 'KeyT', altKey: true });
    await tick();
    assert.equal(ev.prevented, true);
    assert.equal(outside.prevented, false);
    assert.deepEqual(h.log, ['run Пункт src']);
  });

  it('сочетание недоступной записи поглощено, причина - сообщением (удалённая сессия)', async () => {
    const h = harness(set(rec('Сборка', { kind: 'console', hotkey: 'Alt+B' }), builtin(BUILTIN_LABELS.open, { hotkey: 'Alt+O' })), { ctx: { sessionId: '7', remote: true }, refuse: 'в удалённой сессии консольных команд нет' });
    const f = h.row('a.ts');
    const a = h.fire(f, 'keydown', { key: 'b', code: 'KeyB', altKey: true });
    const b = h.fire(f, 'keydown', { key: 'o', code: 'KeyO', altKey: true });
    await tick();
    assert.equal(a.prevented && b.prevented, true);
    assert.ok(h.log.includes('say Сборка: в удалённой сессии консольных команд нет'));
    assert.ok(h.log.includes(`say ${BUILTIN_LABELS.open}: в удалённой сессии недоступно`));
    assert.equal(h.log.some((l) => l.startsWith('open ')), false);
  });

  it('«Запустить в терминале» из меню и жестом идёт запуском файла; у незапускаемого клик отдан строке', async () => {
    const items = set(builtin(BUILTIN_LABELS.run, { gesture: 'alt+left' }));
    const h = harness(items, { menu: BUILTIN_LABELS.run });
    const f = h.row('x.sh');
    h.fire(f, 'contextmenu', { button: 2 });
    await tick();
    h.fire(f, 'click', { altKey: true });
    await tick();
    assert.deepEqual(h.log.filter((l) => l !== 'menu'), ['runFile /r/x.sh', 'runFile /r/x.sh']);
    const h2 = harness(items, { runnable: false });
    h2.fire(h2.row('a.txt'), 'click', { altKey: true });
    await tick();
    assert.deepEqual(h2.log, ['default a.txt']);
  });

  it('встроенные: относительный путь (у корня «.»), вставка в сессию, открыть в системе; у удалённого с диска файла - «файла нет на диске»', async () => {
    const h = harness(set(builtin(BUILTIN_LABELS.copyRel, { gesture: 'alt+left' }), builtin(BUILTIN_LABELS.paste, { gesture: 'alt+middle' }), builtin(BUILTIN_LABELS.open, { gesture: 'alt+right' })));
    const f = h.row('src/a.ts');
    h.fire(f, 'click', { altKey: true });
    h.fire(f, 'auxclick', { button: 1, altKey: true });
    h.fire(f, 'contextmenu', { button: 2, altKey: true });
    h.fire(h.row('gone.ts', 'file', { deleted: '1' }), 'contextmenu', { button: 2, altKey: true });
    h.fire(h.row('', 'root'), 'click', { altKey: true });
    await tick();
    assert.deepEqual(h.log.sort(), ['copy .', 'copy src/a.ts', 'open /r/src/a.ts', 'paste /r/src/a.ts', `say ${BUILTIN_LABELS.open}: файла нет на диске`]);
  });

  it('ST-22001 AC-10: в удалённой сессии «Копировать путь» кладёт путь на хосте; «Удалить» и «Открыть в системе» выключены с причиной', async () => {
    const ctx = { sessionId: '7', remote: true };
    const copy = harness(BUILTIN_ITEMS, { ctx, menu: BUILTIN_LABELS.copyPath });
    copy.fire(copy.row('src/a.ts'), 'contextmenu', { button: 2 });
    await tick();
    assert.deepEqual(copy.log, ['menu', 'copy /r/src/a.ts']);
    const off = copy.menus[0]?.filter((e) => !e.enabled && !e.separator).map((e) => e.text);
    assert.deepEqual(off, [`${BUILTIN_LABELS.open} - в удалённой сессии недоступно`, `${BUILTIN_LABELS.run} - в удалённой сессии недоступно`, `${BUILTIN_LABELS.trash} - в удалённой сессии недоступно`]);
    const trash = harness(BUILTIN_ITEMS, { ctx, menu: BUILTIN_LABELS.trash });
    trash.fire(trash.row('src/a.ts'), 'contextmenu', { button: 2 });
    await tick();
    assert.deepEqual(trash.log, ['menu', `say ${BUILTIN_LABELS.trash}: в удалённой сессии недоступно`]);
  });

  it('«Удалить» из меню: путь строки - в корзину; отказ главной части - сообщением', async () => {
    const ok = harness(BUILTIN_ITEMS, { menu: BUILTIN_LABELS.trash });
    ok.fire(ok.row('src/a.ts'), 'contextmenu', { button: 2 });
    await tick();
    assert.deepEqual(ok.log, ['menu', 'trash /r/src/a.ts']);
    const refused = harness(BUILTIN_ITEMS, { menu: BUILTIN_LABELS.trash, trash: 'Файл не найден' });
    refused.fire(refused.row('src/a.ts'), 'contextmenu', { button: 2 });
    await tick();
    assert.deepEqual(refused.log, ['menu', 'trash /r/src/a.ts', `say ${BUILTIN_LABELS.trash}: Файл не найден`]);
  });

  it('ST-22003 AC-6: сессия завершилась - «Вставить путь в сессию» отказ «сессия завершена»', async () => {
    const h = harness(set(builtin(BUILTIN_LABELS.paste, { gesture: 'alt+left' })), { ctx: { sessionId: '7', exited: true } });
    h.fire(h.row('a.ts'), 'click', { altKey: true });
    await tick();
    assert.deepEqual(h.log, [`say ${BUILTIN_LABELS.paste}: сессия завершена`]);
  });

  it('ST-22003 AC-10: дерево проекта без сессии - двойной жест открывает одну сессию', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness([rec('Объясни', { gesture: 'alt+left' })], { ctx: {}, run: () => gate });
    const f = h.row('src/a b.ts');
    h.fire(f, 'click', { altKey: true });
    h.fire(f, 'click', { altKey: true });
    await tick();
    assert.deepEqual(h.log, ['run Объясни src/a b.ts']);
    release();
    await tick();
    h.fire(f, 'click', { altKey: true });
    await tick();
    assert.equal(h.log.length, 2);
  });

  it('на macOS Ctrl и левый клик - меню, файл не открыт; Cmd и левый - жест ctrl+left', async () => {
    const h = harness([rec('Cmd', { gesture: 'ctrl+left' })], { mac: true });
    const f = h.row('a.ts');
    const click = h.fire(f, 'click', { ctrlKey: true });
    h.fire(f, 'contextmenu', { button: 0, ctrlKey: true });
    h.fire(f, 'click', { metaKey: true });
    await tick();
    assert.equal(click.stopped, true);
    assert.deepEqual(h.log, ['run Cmd a.ts', 'menu']);
  });
});
