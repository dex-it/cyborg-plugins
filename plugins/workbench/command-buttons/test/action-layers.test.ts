import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkActionsLayer, findRecord, mergeLayer, resolveActions, splitLayer, type ActionsConfig } from '../action-layers.ts';
import { expandCommand, resolveBar, setDefaultCommandsForTest, type ButtonIssue } from '../commands.ts';
import { BUILTIN_LABELS, type ActionEntry } from '../actions.ts';

const empty: ActionsConfig = { global: undefined, workspace: undefined, globalActions: undefined, workspaceActions: undefined };
const file = (entries: unknown[]) => ({ version: 1, entries });
const check = (entries: unknown[], config: ActionsConfig = empty, layer: 'global' | 'workspace' = 'workspace', mac = false) => checkActionsLayer(layer, entries as ActionEntry[], config, mac);
const said = (issues: ButtonIssue[], text: string): boolean => issues.some((i) => i.message.includes(text));
const tree = (label: string, extra: Record<string, unknown> = {}) => ({ place: 'tree', label, text: `t ${label}`, ...extra });
const treeRow = (view: ReturnType<typeof resolveActions>, label: string) => view.tree.find((r) => r.record.label === label);

describe('Слои действий: маска и встроенные при записи', () => {
  it('ST-22001 AC-16: пустой шаблон и «/» в маске - отказ записи слоя', () => {
    const comma = check([tree('Тесты', { mask: ',' })]);
    assert.equal(comma.ok, false);
    assert.ok(said(comma.issues, 'пустой шаблон в маске'));
    const spaces = check([tree('Тесты', { mask: '   ' })]);
    assert.equal(spaces.ok, false);
    assert.ok(said(spaces.issues, 'пустой шаблон в маске'));
    const slash = check([tree('Тесты', { mask: 'src/*' })]);
    assert.equal(slash.ok, false);
    assert.ok(said(slash.issues, 'маска сверяется с именем, без /'));
    assert.equal(check([tree('Тесты', { mask: '*.test.ts, *.spec.ts' })]).ok, true);
  });

  it('цель п.6.3: в файле снаружи маска «src/*» отброшена с замечанием, запись остаётся', () => {
    const view = resolveActions({ ...empty, globalActions: file([tree('Тесты', { mask: 'src/*' })]) }, false);
    assert.ok(said(view.issues, 'маска сверяется с именем, без /'));
    assert.equal(findRecord(view, 'tree', 'Тесты')?.mask, undefined);
  });

  it('ST-22001 AC-9: смена подписи, текста или вида встроенного пункта - отказ, запись не изменена', () => {
    const text = check([{ place: 'tree', label: BUILTIN_LABELS.copyPath, text: 'echo' }]);
    assert.equal(text.ok, false);
    assert.ok(said(text.issues, 'у встроенного пункта меняются только выключение, порядок, сочетание и жест'));
    const renamed = check([{ place: 'tree', label: 'Путь', kind: 'builtin', text: '' }]);
    assert.equal(renamed.ok, false, 'переименование - новая запись вида «встроенное»');
    assert.ok(said(renamed.issues, 'вид «встроенное»'));
    const view = resolveActions({ ...empty, globalActions: file([{ place: 'tree', label: BUILTIN_LABELS.copyPath, text: 'echo', kind: 'console', mode: 'background' }]) }, false);
    const row = treeRow(view, BUILTIN_LABELS.copyPath);
    assert.deepEqual([row?.record.kind, row?.record.text, row?.record.from], ['builtin', '', 'builtin']);
    assert.equal(view.tree.filter((r) => r.record.label === 'Путь').length, 0);
  });

  it('цель п.7.10: у встроенного пункта слой меняет выключение, порядок, сочетание и жест, остальное - отказ', () => {
    const edit = [
      { place: 'tree', label: BUILTIN_LABELS.open, hotkey: 'Alt+O', gesture: 'alt+left' },
      { place: 'tree', label: BUILTIN_LABELS.copyPath, disabled: true },
    ];
    assert.equal(check(edit).ok, true);
    const view = resolveActions({ ...empty, workspaceActions: file(edit) }, false);
    assert.deepEqual(
      view.tree.map((r) => r.record.label),
      [BUILTIN_LABELS.open, BUILTIN_LABELS.copyPath, BUILTIN_LABELS.copyRel, BUILTIN_LABELS.paste, BUILTIN_LABELS.run, BUILTIN_LABELS.trash],
      'порядок слоя',
    );
    const open = findRecord(view, 'tree', BUILTIN_LABELS.open);
    assert.deepEqual([open?.hotkey, open?.gesture], ['Alt+O', 'alt+left']);
    assert.equal(findRecord(view, 'tree', BUILTIN_LABELS.copyPath), null, 'выключенная');
    for (const field of [{ description: 'd' }, { mask: '*.ts' }, { applies: 'file' }, { submit: true }]) {
      const r = check([{ place: 'tree', label: BUILTIN_LABELS.open, ...field }]);
      assert.equal(r.ok, false, JSON.stringify(field));
      assert.equal(r.issues[0].field, Object.keys(field)[0]);
    }
    assert.equal(check([{ place: 'tree', label: BUILTIN_LABELS.open, kind: 'console', mode: 'terminal' }]).ok, false);
  });
});

describe('Слои действий: жест, предел, ключ, сочетание', () => {
  it('ST-22002 AC-6: один жест у двух пунктов слоя - «жест занят»; в двух слоях - у верхнего, у нижнего «жест отдан»', () => {
    const same = check([tree('A', { gesture: 'alt+left' }), tree('B', { gesture: 'alt+left' })]);
    assert.equal(same.ok, false);
    assert.ok(said(same.issues, 'жест занят: «A»'));
    const config = { ...empty, globalActions: file([tree('A', { gesture: 'alt+left' })]), workspaceActions: file([tree('B', { gesture: 'alt+left' })]) };
    assert.equal(check([tree('B', { gesture: 'alt+left' })], config).ok, true);
    const view = resolveActions(config, false);
    assert.equal(treeRow(view, 'A')?.gestureLostTo, 'B');
    assert.equal(findRecord(view, 'tree', 'A')?.gesture, undefined);
    assert.equal(findRecord(view, 'tree', 'B')?.gesture, 'alt+left');
    assert.deepEqual(view.issues, []);
  });

  it('ST-22002 AC-6: жест Shift и правый клик отдан другому пункту - «Копировать путь» его теряет', () => {
    const view = resolveActions({ ...empty, globalActions: file([tree('Мой', { gesture: 'shift+right' })]) }, false);
    assert.equal(treeRow(view, BUILTIN_LABELS.copyPath)?.gestureLostTo, 'Мой');
    assert.equal(findRecord(view, 'tree', BUILTIN_LABELS.copyPath)?.gesture, undefined);
    const free = resolveActions({ ...empty, globalActions: file([tree('Мой', { gesture: 'shift+right', disabled: true })]) }, false);
    assert.equal(findRecord(free, 'tree', BUILTIN_LABELS.copyPath)?.gesture, 'shift+right', 'выключенная запись жест освобождает');
  });

  it('ST-22002 AC-7: 30 пунктов дерева приняты, 31-й - «больше 30 записей у места», кнопку полосы завести можно', () => {
    const thirty = Array.from({ length: 30 }, (_, i) => tree(`П${i}`));
    assert.equal(check(thirty).ok, true);
    const over = check([...thirty, tree('П30')]);
    assert.equal(over.ok, false);
    assert.ok(said(over.issues, 'больше 30 записей у места'));
    assert.equal(check([...thirty, { place: 'bar', label: 'Кнопка', text: 'к' }]).ok, true);
  });

  it('цель п.6.4: предел - на место; правка встроенных, в том числе сочетания, предел не тратит', () => {
    const thirty = Array.from({ length: 30 }, (_, i) => tree(`П${i}`));
    const builtins = [
      { place: 'tree', label: BUILTIN_LABELS.copyRel, disabled: true },
      { place: 'tree', label: BUILTIN_LABELS.paste, gesture: 'middle' },
      { place: 'tree', label: BUILTIN_LABELS.open, hotkey: 'Alt+O' },
      { place: 'tree', label: BUILTIN_LABELS.run },
    ];
    assert.equal(check([...builtins, ...thirty]).ok, true);
    const bars = Array.from({ length: 30 }, (_, i) => ({ place: 'bar', label: `К${i}`, text: 'к' }));
    assert.equal(check([...bars, ...thirty]).ok, true, '30 кнопок полосы и 30 пунктов дерева');
    assert.equal(check([...bars, { place: 'bar', label: 'К30', text: 'к' }]).ok, false);
  });

  it('ST-22002 AC-8: «Сборка» на полосе и «Сборка» в дереве - две записи', () => {
    const entries = [{ place: 'bar', label: 'Сборка', text: 'собери' }, tree('Сборка')];
    assert.equal(check(entries).ok, true);
    const view = resolveActions({ ...empty, workspaceActions: file(entries) }, false);
    assert.equal(findRecord(view, 'bar', 'Сборка')?.text, 'собери');
    assert.equal(findRecord(view, 'tree', 'Сборка')?.text, 't Сборка');
  });

  it('ST-22002 AC-10: пункт дерева и кнопка полосы с одним сочетанием в слое - «сочетание занято»; Shift+F10 - «занято меню дерева»', () => {
    const r = check([{ place: 'bar', label: 'Кнопка', text: 'к', hotkey: 'Alt+T' }, tree('Пункт', { hotkey: 'Alt+T' })]);
    assert.equal(r.ok, false);
    assert.ok(said(r.issues, 'сочетание занято: «Кнопка»'));
    const menu = check([tree('Пункт', { hotkey: 'Shift+F10' })]);
    assert.equal(menu.ok, false);
    assert.ok(said(menu.issues, 'занято меню дерева'));
    assert.equal(check([{ place: 'bar', label: 'Кнопка', text: 'к', hotkey: 'Shift+F10' }]).ok, true, 'у кнопки полосы Shift+F10 допустим');
  });

  it('ST-22002 AC-14: в файле, правленном руками, сочетание у кнопки полосы, у пункта дерева замечание', () => {
    const view = resolveActions({ ...empty, workspace: [{ label: 'Кнопка', text: 'к', hotkey: 'Alt+T' }], workspaceActions: file([tree('Пункт', { hotkey: 'Alt+T' })]) }, false);
    assert.equal(findRecord(view, 'bar', 'Кнопка')?.hotkey, 'Alt+T');
    assert.equal(findRecord(view, 'tree', 'Пункт')?.hotkey, undefined);
    assert.equal(treeRow(view, 'Пункт')?.hotkeyLostTo, 'Кнопка');
    const issue = view.issues.find((i) => i.field === 'hotkey');
    assert.equal(issue?.label, 'Пункт');
    assert.equal(issue?.place, 'tree');
  });

  it('ST-22002 AC-14: сочетание поверх мест - запись верхнего слоя забирает его у кнопки полосы без замечания', () => {
    const view = resolveActions({ ...empty, global: [{ label: 'Кнопка', text: 'к', hotkey: 'Alt+T' }], workspaceActions: file([tree('Пункт', { hotkey: 'Alt+T' })]) }, false);
    assert.equal(view.bar.find((b) => b.label === 'Кнопка')?.hotkeyLostTo, 'Пункт');
    assert.equal(findRecord(view, 'bar', 'Кнопка')?.hotkey, undefined);
    assert.equal(findRecord(view, 'tree', 'Пункт')?.hotkey, 'Alt+T');
    assert.deepEqual(view.issues, []);
  });

  it('ST-22002 AC-15: стрелка, Home, Enter, пробел, Alt+стрелка, клавиша меню - «недопустимая форма»; Shift+F10 - «занято меню дерева»', () => {
    for (const hotkey of ['ArrowDown', 'Down', 'Home', 'End', 'Enter', 'Space', ' ', 'Alt+ArrowDown', 'Alt+Down', 'ContextMenu', 'Menu']) {
      const r = check([tree('Пункт', { hotkey })]);
      assert.equal(r.ok, false, hotkey);
      assert.ok(said(r.issues, 'недопустимая форма'), hotkey);
    }
    assert.ok(said(check([tree('Пункт', { hotkey: 'Shift+F10' })]).issues, 'занято меню дерева'));
    assert.equal(check([tree('Пункт', { hotkey: 'Alt+T' })]).ok, true);
  });

  it('цель п.7.16: в файле снаружи повтор сочетания и жеста в слое - у стоящей раньше, у второй замечание, запись остаётся', () => {
    const view = resolveActions({ ...empty, globalActions: file([tree('A', { hotkey: 'Alt+T', gesture: 'middle' }), tree('B', { hotkey: 'Alt+T', gesture: 'middle' })]) }, false);
    assert.deepEqual([findRecord(view, 'tree', 'A')?.hotkey, findRecord(view, 'tree', 'A')?.gesture], ['Alt+T', 'middle']);
    const b = findRecord(view, 'tree', 'B');
    assert.ok(b);
    assert.deepEqual([b.hotkey, b.gesture], [undefined, undefined]);
    assert.ok(said(view.issues, '«B»: сочетание занято: «A»'));
    assert.ok(said(view.issues, '«B»: жест занят: «A»'));
  });
});

describe('Слои действий: поля записи', () => {
  it('FR-22001: консольная без режима, режим у текста агенту, применимость, маска и жест у полосы - отказ', () => {
    assert.ok(said(check([tree('К', { kind: 'console' })]).issues, 'режим консольной команды не задан'));
    assert.ok(said(check([tree('К', { mode: 'terminal' })]).issues, 'поле не применимо'));
    for (const field of [{ applies: 'file' }, { mask: '*.ts' }, { gesture: 'middle' }]) {
      const r = check([{ place: 'bar', label: 'К', text: 'к', ...field }]);
      assert.equal(r.ok, false);
      assert.ok(said(r.issues, 'поле не применимо'));
    }
    assert.equal(check([tree('К', { kind: 'console', mode: 'background', applies: 'file', mask: '*.ts', gesture: 'alt+left' })]).ok, true);
  });

  it('цель п.6.8: частичная запись меняет режим, жест, сочетание, маску и выключение, но не вид', () => {
    const global = file([tree('Тесты', { kind: 'console', mode: 'terminal', text: 'npm test {path}' })]);
    const config = { ...empty, globalActions: global };
    const partial = [{ place: 'tree', label: 'Тесты', mode: 'background', gesture: 'alt+left', hotkey: 'Alt+T', mask: '*.ts', applies: 'file' }];
    assert.equal(check(partial, config).ok, true);
    const view = resolveActions({ ...config, workspaceActions: file(partial) }, false);
    const r = findRecord(view, 'tree', 'Тесты');
    assert.deepEqual([r?.kind, r?.mode, r?.gesture, r?.hotkey, r?.mask, r?.applies, r?.text], ['console', 'background', 'alt+left', 'Alt+T', '*.ts', 'file', 'npm test {path}']);
    const kind = check([{ place: 'tree', label: 'Тесты', kind: 'agent' }], config);
    assert.equal(kind.ok, false);
    assert.ok(said(kind.issues, 'вид меняется только полной записью'));
    const outside = resolveActions({ ...config, workspaceActions: file([{ place: 'tree', label: 'Тесты', kind: 'agent', disabled: true }]) }, false);
    assert.ok(said(outside.issues, 'вид меняется только полной записью'));
    assert.equal(outside.tree.find((t) => t.record.label === 'Тесты')?.record.kind, 'console', 'в файле снаружи вид отброшен');
    assert.equal(outside.tree.find((t) => t.record.label === 'Тесты')?.record.disabled, true, 'прочие поля приняты');
    const full = resolveActions({ ...config, workspaceActions: file([tree('Тесты', { text: 'запусти тесты' })]) }, false);
    assert.deepEqual([findRecord(full, 'tree', 'Тесты')?.kind, findRecord(full, 'tree', 'Тесты')?.mode], ['agent', undefined], 'вид меняет полная запись');
  });

  it('цель п.7.18: режим в частичной записи над текстом агенту - отказ при записи, в файле снаружи отброшен с замечанием', () => {
    const config = { ...empty, globalActions: file([tree('Агент')]) };
    const r = check([{ place: 'tree', label: 'Агент', mode: 'background' }], config);
    assert.equal(r.ok, false);
    assert.equal(r.issues[0].field, 'mode');
    assert.ok(said(r.issues, 'поле не применимо'));
    const view = resolveActions({ ...config, workspaceActions: file([{ place: 'tree', label: 'Агент', mode: 'background', gesture: 'middle' }]) }, false);
    assert.ok(said(view.issues, 'поле не применимо'));
    assert.deepEqual([findRecord(view, 'tree', 'Агент')?.mode, findRecord(view, 'tree', 'Агент')?.gesture], [undefined, 'middle']);
  });

  it('цель п.7.34: текст консольной команды - одна строка: перевод строки, табуляция и управляющие знаки - отказ', () => {
    for (const text of ['make\nrm -rf /', 'a\tb', 'a\u0007b', 'a\u2028b']) {
      const r = check([tree('К', { kind: 'console', mode: 'terminal', text })]);
      assert.equal(r.ok, false, JSON.stringify(text));
      assert.equal(r.issues[0].field, 'text');
    }
  });

  it('цель п.7.17: в файле снаружи негодная подпись, текст, вид или место - запись пропущена; негодное необязательное поле - отброшено', () => {
    const view = resolveActions(
      {
        ...empty,
        globalActions: file([
          { place: 'tree', label: '', text: 't' },
          { place: 'tree', label: 'Текст', text: 'a\nb' },
          { place: 'tree', label: 'Вид', text: 't', kind: 'shell' },
          { place: 'menu', label: 'Место', text: 't' },
          tree('Поля', { hotkey: 'Ctrl+C', gesture: 'left', mask: 'a/b', description: 7, disabled: 'да', applies: 'всё' }),
        ]),
      },
      false,
    );
    assert.equal(findRecord(view, 'tree', 'Текст'), null);
    assert.equal(findRecord(view, 'tree', 'Вид'), null);
    assert.equal(findRecord(view, 'tree', 'Место'), null);
    assert.equal(view.issues.filter((i) => i.dropped).length, 4);
    const kept = findRecord(view, 'tree', 'Поля');
    assert.ok(kept);
    assert.deepEqual([kept.hotkey, kept.gesture, kept.mask, kept.description, kept.disabled, kept.applies], [undefined, undefined, undefined, undefined, false, 'any']);
    for (const field of ['hotkey', 'gesture', 'mask', 'description', 'disabled', 'applies']) assert.ok(view.issues.some((i) => i.label === 'Поля' && i.field === field), field);
  });

  it('цель п.7.17: в предел места считаются выключенные и частичные записи, кроме правки встроенных', () => {
    const below = Array.from({ length: 20 }, (_, i) => tree(`Н${i}`));
    const own = [
      ...Array.from({ length: 20 }, (_, i) => ({ place: 'tree', label: `Н${i}`, disabled: true })),
      ...Array.from({ length: 10 }, (_, i) => tree(`С${i}`, { disabled: true })),
      { place: 'tree', label: BUILTIN_LABELS.copyRel, disabled: true },
      tree('Лишний'),
    ];
    const view = resolveActions({ ...empty, globalActions: file(below), workspaceActions: file(own) }, false);
    assert.ok(said(view.issues, '«Лишний»: больше 30 записей у места'));
    assert.equal(findRecord(view, 'tree', 'Лишний'), null);
    assert.equal(findRecord(view, 'tree', BUILTIN_LABELS.copyRel), null, 'правка встроенного принята');
  });

  it('цель п.7.19: имена полей файла слоя - латиницей', () => {
    const split = splitLayer([tree('П', { kind: 'console', mode: 'terminal', applies: 'file', mask: '*.ts', gesture: 'middle', hotkey: 'Alt+P', description: 'д', disabled: false, submit: false }) as ActionEntry], []);
    for (const e of split.actions.entries) for (const key of Object.keys(e)) assert.match(key, /^[a-z]+$/);
  });

  it('цель п.7.25: жест в файле слоя не зависит от системы', () => {
    const entries = [tree('П', { gesture: 'ctrl+left' })];
    const linux = mergeLayer(undefined, file(entries), 'global', false).entries;
    const mac = mergeLayer(undefined, file(entries), 'global', true).entries;
    assert.deepEqual(linux, mac);
    assert.equal(linux[0].gesture, 'ctrl+left');
  });

  it('ST-22003 AC-11: подстановка дерева у кнопки полосы - предупреждение без отказа, в сессию {path} уходит как есть', () => {
    const r = check([{ place: 'bar', label: 'Путь', text: 'посмотри {path}' }]);
    assert.equal(r.ok, true);
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0].message, /\{path\}/);
    const view = resolveActions({ ...empty, workspace: [{ label: 'Путь', text: 'посмотри {path}' }] }, false);
    const text = findRecord(view, 'bar', 'Путь')?.text as string;
    assert.deepEqual(expandCommand(text, {}), { ok: true, text: 'посмотри {path}' });
    assert.deepEqual(check([tree('Путь', { text: 'посмотри {path}' })]).warnings, [], 'у дерева это подстановка');
  });
});

describe('Слои действий: слой из двух файлов', () => {
  it('цель п.7.12: в свой файл - записи дерева, консольные и правки над ними и над встроенными; в commands - только кнопки агенту без новых полей', () => {
    const below = resolveActions({ ...empty, globalActions: file([{ place: 'bar', label: 'Сборка', kind: 'console', mode: 'background', text: 'make' }]) }, false).records;
    const entries: ActionEntry[] = [
      { place: 'bar', label: 'Агент', text: 'сделай', kind: 'agent', submit: true },
      { place: 'bar', label: 'Сборка', hotkey: 'Alt+B' },
      { place: 'bar', label: 'Тест', kind: 'console', mode: 'terminal', text: 'npm test' },
      { place: 'tree', label: BUILTIN_LABELS.copyRel, disabled: true },
      { place: 'tree', label: 'Пункт', text: 'смотри {path}' },
    ];
    const split = splitLayer(entries, below);
    assert.deepEqual(split.commands, [{ label: 'Агент', text: 'сделай', submit: true }]);
    assert.deepEqual(
      split.actions.entries.map((e) => [e.place, e.label, e.after]),
      [
        ['bar', 'Сборка', 'Агент'],
        ['bar', 'Тест', 'Сборка'],
        ['tree', BUILTIN_LABELS.copyRel, undefined],
        ['tree', 'Пункт', undefined],
      ],
    );
    assert.equal(split.actions.version, 1);
  });

  it('цель п.7.13: слой - один упорядоченный набор: раскладка и склейка сохраняют порядок полосы', () => {
    const entries: ActionEntry[] = [
      { place: 'bar', label: 'К1', kind: 'console', mode: 'terminal', text: 'a' },
      { place: 'bar', label: 'А1', text: 'a' },
      { place: 'bar', label: 'К2', kind: 'console', mode: 'terminal', text: 'b' },
      { place: 'bar', label: 'К3', kind: 'console', mode: 'background', text: 'c' },
      { place: 'bar', label: 'А2', text: 'b' },
      { place: 'tree', label: 'Д', text: 'd' },
    ];
    const split = splitLayer(entries, []);
    const merged = mergeLayer(split.commands, JSON.parse(JSON.stringify(split.actions)), 'workspace', false);
    assert.deepEqual(merged.issues, []);
    assert.deepEqual(merged.entries.map((e) => e.label), ['К1', 'А1', 'К2', 'К3', 'А2', 'Д']);
    const view = resolveActions({ ...empty, workspace: split.commands, workspaceActions: split.actions }, false);
    assert.deepEqual(view.bar.map((b) => b.label), ['К1', 'А1', 'К2', 'К3', 'А2']);
    assert.deepEqual(view.bar.map((b) => b.kind ?? 'agent'), ['console', 'agent', 'console', 'console', 'agent']);
  });

  it('цель п.7.13: записи своего файла с одним якорем встают за ним в порядке файла, без якоря - в конец', () => {
    const own = [
      { place: 'bar', label: 'К1', kind: 'console', mode: 'terminal', text: 'a', after: 'А1' },
      { place: 'bar', label: 'К2', kind: 'console', mode: 'terminal', text: 'b', after: 'А1' },
      { place: 'bar', label: 'К0', kind: 'console', mode: 'terminal', text: 'c', after: null },
      { place: 'bar', label: 'К9', kind: 'console', mode: 'terminal', text: 'd', after: 'Нет' },
    ];
    const merged = mergeLayer([{ label: 'А1', text: 'a' }, { label: 'А2', text: 'b' }], file(own), 'global', false);
    assert.deepEqual(merged.entries.map((e) => e.label), ['К0', 'А1', 'К1', 'К2', 'А2', 'К9']);
    assert.deepEqual(merged.issues, []);
  });

  it('цель п.7.13: один ключ в двух файлах слоя - замечание, действует запись commands', () => {
    const view = resolveActions({ ...empty, workspace: [{ label: 'Сборка', text: 'собери' }], workspaceActions: file([{ place: 'bar', label: 'сборка', kind: 'console', mode: 'terminal', text: 'make' }]) }, false);
    assert.ok(said(view.issues, 'запись «сборка» есть в обоих файлах слоя'));
    assert.deepEqual([findRecord(view, 'bar', 'Сборка')?.kind, findRecord(view, 'bar', 'Сборка')?.text], ['agent', 'собери']);
  });

  it('цель п.7.13: предел считается по слою целиком, по обоим файлам', () => {
    const commands = Array.from({ length: 25 }, (_, i) => ({ label: `А${i}`, text: 'a' }));
    const own = Array.from({ length: 6 }, (_, i) => ({ place: 'bar', label: `К${i}`, kind: 'console', mode: 'terminal', text: 'k' }));
    const merged = mergeLayer(commands, file(own), 'global', false);
    assert.equal(merged.entries.length, 30);
    assert.ok(said(merged.issues, '«К5»: больше 30 записей у места'));
  });

  it('файл действий не той версии - замечание, записи не читаются', () => {
    const merged = mergeLayer(undefined, { version: 2, entries: [tree('П')] }, 'global', false);
    assert.deepEqual(merged.entries, []);
    assert.equal(merged.issues.length, 1);
  });
});

describe('Слои действий: прежние файлы', () => {
  const configs: ActionsConfig[] = [
    empty,
    { ...empty, global: [{ label: 'A', text: 'a', hotkey: 'Alt+S' }, { label: 'B', text: 'b', hotkey: 'alt+s' }] },
    { ...empty, global: [{ label: 'Деплой', text: 'д', hotkey: 'F2' }], workspace: [{ label: 'Мердж', hotkey: 'F2' }, { label: 'Приберись', disabled: true }, { label: 'Сливай', disabled: true }] },
    { ...empty, workspace: [{ label: 'Нет', hotkey: 'Alt+N' }, { label: 'X', text: 'x', submt: true }, 5, { label: 'Сливай', text: 'сливай', submit: true, hotkey: 'F1', description: 'Фраза «сливай»: слить PR текущей ветки.' }] },
  ];
  it('resolveActions на прежних файлах даёт полосу, равную resolveBar', () => {
    setDefaultCommandsForTest([
      { label: 'Сливай', text: 'сливай', submit: true, hotkey: 'F1', description: 'Фраза «сливай»: слить PR текущей ветки.' },
      { label: 'Сделай PR', text: 'сделай PR', submit: true, hotkey: 'F2' },
      { label: 'Приберись', text: 'приберись', submit: true, hotkey: 'F4' },
    ]);
    try {
      for (const config of configs) {
        const old = resolveBar(config, false);
        const view = resolveActions(config, false);
        assert.deepEqual(view.bar, old.rows, JSON.stringify(config));
        assert.deepEqual(view.issues, old.issues);
        assert.deepEqual(
          view.records.filter((r) => r.place === 'bar').map((r) => [r.label, r.text, r.submit, r.hotkey, r.description]),
          old.buttons.map((b) => [b.label, b.text, b.submit, b.hotkey, b.description]),
        );
      }
    } finally {
      setDefaultCommandsForTest([]);
    }
  });

  it('findRecord: нет записи либо выключена - null', () => {
    const view = resolveActions({ ...empty, global: [{ label: 'A', text: 'a', disabled: true }] }, false);
    assert.equal(findRecord(view, 'bar', 'A'), null);
    assert.equal(findRecord(view, 'bar', 'Нет'), null);
    assert.equal(findRecord(view, 'tree', BUILTIN_LABELS.copyPath)?.kind, 'builtin');
  });
});
