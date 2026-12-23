// Тесты ai-cyborg (якорь 6fd308f), чьи функции заменены (`mergeCommands`, `checkCommandsText`, `saveCommandsText`, `ProjectStore`), а поведение
// осталось: имена и утверждения прежние, вызовы - нынешние (`resolveBar`, `checkLayer`, служба кнопок, файл проекта). Построчно - parity/ai-cyborg-tests.json.

import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fixtureRepo } from '@cyborg-plugins/fixtures';
import './legacy-commands.ts';
import { checkLayer, DESCRIPTION_MAX, MAX_COMMANDS_TEXT, parseCommands, resolveBar, type LayerCheck } from '../commands.ts';
import { MAX_PROMPTS_TEXT } from '../prompts.ts';
import { ButtonsService } from '../service.ts';
import { rig } from './kit.ts';

const bar = (global?: unknown, mac = true) => resolveBar({ global, workspace: undefined }, mac);
const check = (raw: unknown, mac: boolean): LayerCheck => checkLayer('global', raw, { global: undefined, workspace: undefined }, mac);
const refusal = (result: LayerCheck): string => (result.ok ? '' : result.issues.map((i) => i.message).join('\n'));

describe('Кнопки: встроенные и общий слой', () => {
  it('одноимённая кнопка заменяет встроенную на её месте, без учёта регистра; новые идут следом', () => {
    const { buttons } = bar([{ label: 'сливай', text: 'merge it', submit: false }, { label: 'Новая', text: 'n' }]);
    assert.deepEqual(buttons.map((b) => b.label), ['Сливай', 'Сделай PR', 'Мердж', 'Приберись', 'Новая'], 'подпись остаётся подписью нижней кнопки');
    assert.equal(buttons[0]?.text, 'merge it');
    assert.equal(buttons.length, bar().buttons.length + 1);
  });

  it('порядок записей двигает и встроенные кнопки; кнопка, которую слой не назвал, идёт за названной перед ней', () => {
    const { buttons } = bar([{ label: 'Моя', text: 'м' }, { label: 'Приберись' }, { label: 'Сливай' }]);
    assert.deepEqual(buttons.map((b) => b.label), ['Моя', 'Приберись', 'Сливай', 'Сделай PR', 'Мердж']);
    assert.deepEqual(buttons[1], bar().buttons[3], 'запись только с label берёт содержимое встроенной');
    assert.deepEqual(buttons.slice(3), bar().buttons.slice(1, 3), 'неназванные встроенные не изменились');
    assert.equal(buttons[1]?.hotkey, 'F4');
  });
});

describe('Кнопки: общий набор и набор воркспейса', () => {
  const shared = [{ label: 'Мердж', text: 'смерджи {pr}', submit: true, hotkey: 'F3' }, { label: 'Фикс', text: 'исправь', submit: true, hotkey: 'F5' }];

  it('общий набор ложится на встроенные: замена на месте, новые следом', () => {
    const base = bar(shared).buttons;
    assert.deepEqual(base.map((b) => b.label), ['Сливай', 'Сделай PR', 'Мердж', 'Приберись', 'Фикс']);
    assert.equal(base[2]?.text, 'смерджи {pr}');
  });

  it('копия встроенной кнопки в файле воркспейса не заслоняет общую кнопку', () => {
    const copies = bar().buttons.map((b) => ({ ...b }));
    const { buttons } = resolveBar({ global: shared, workspace: copies }, true);
    assert.equal(buttons.find((b) => b.label === 'Мердж')?.text, 'смерджи {pr}');
    assert.equal(buttons.length, bar(shared).buttons.length);
  });

  it('запись слоя хранит только отличия от нижнего: правка общего набора доходит до воркспейса', async () => {
    const saved: unknown[][] = [];
    const buttons = new ButtonsService({
      commands: { read: async () => ({ raw: shared }), saveCommands: async () => undefined },
      prompts: { read: async () => ({ raw: undefined }), savePrompts: async () => undefined },
      project: { read: async () => ({ id: 'p', name: 'P', commands: undefined }), save: async (_id, c) => void saved.push(c) },
      mac: true,
      announce: () => undefined,
    });
    const mine = { label: 'New', text: '/new', submit: true };
    const effective = bar(shared).buttons;
    assert.deepEqual(await buttons.saveText(JSON.stringify([...effective, mine]), 'workspace'), {});
    assert.deepEqual(saved, [[mine]]);
    saved.length = 0;
    await buttons.saveText(JSON.stringify(effective.map((b) => (b.label === 'Фикс' ? { ...b, text: 'исправь всё' } : b))), 'workspace');
    assert.deepEqual(saved, [[{ label: 'Фикс', text: 'исправь всё', submit: true }]]);
  });
});

describe('Кнопки: замечания проверки', () => {
  it('повтор подписи встроенной кнопки называется: вторая запись не попадает на полосу, молча терять её нельзя', () => {
    const list = [{ label: 'Сливай', text: 'a' }, { label: 'сливай', text: 'b' }, { label: 'Своя', text: 'c' }];
    const checked = check(list, true);
    assert.equal(checked.ok, false);
    assert.match(refusal(checked), /«Сливай»: подпись встроенной кнопки повторена/);
    const merged = bar(list);
    assert.equal(merged.buttons.find((b) => b.label === 'Сливай')?.text, 'a');
    assert.equal(merged.problems.length, 1);
  });
});

describe('Кнопки: проверка слоя перед записью', () => {
  it('корректный массив проходит и возвращается как есть', () => {
    const raw = [{ label: 'A', text: 'a', submit: true, hotkey: 'Alt+A' }];
    assert.deepEqual(check(raw, true), { ok: true, entries: raw });
    assert.deepEqual(check([], true), { ok: true, entries: [] });
  });

  it('сочетание, годное только на этой системе, не записывается: файл переносят между системами', () => {
    const cmd = (hotkey: string) => [{ label: 'A', text: 'a', hotkey }];
    assert.match(refusal(check(cmd('CmdOrCtrl+K'), true)), /«A»: сочетание CmdOrCtrl\+K не годится на Linux и Windows: нужен Alt или Cmd/);
    assert.match(refusal(check(cmd('CmdOrCtrl+K'), false)), /hotkey: нужен Alt или Cmd/, 'на Linux та же ошибка названа самим разбором');
    assert.match(refusal(check(cmd('Ctrl+Shift+N'), true)), /не годится на Linux и Windows: сочетание занято приложением/);
    assert.match(refusal(check(cmd('Cmd+Shift+N'), false)), /не годится на macOS: сочетание занято приложением/);
    for (const portable of ['Alt+S', 'CmdOrCtrl+Shift+M', 'Ctrl+Shift+K', 'Cmd+K']) {
      assert.equal(check(cmd(portable), true).ok, true, `mac: ${portable}`);
      assert.equal(check(cmd(portable), false).ok, true, `linux: ${portable}`);
    }
  });
});

describe('Кнопки: описание и отключение', () => {
  it('description сохраняется кнопкой, негодное называется, а кнопка остаётся без описания', () => {
    assert.equal(parseCommands([{ label: 'A', text: 'a', description: ' что делает ' }], true).commands[0]?.description, 'что делает');
    for (const bad of [5, '', '  ', 'a\nb', 'я'.repeat(DESCRIPTION_MAX + 1)]) {
      const { commands, problems } = parseCommands([{ label: 'A', text: 'a', description: bad }], true);
      assert.equal(commands.length, 1);
      assert.equal(commands[0]?.description, undefined);
      assert.match(problems[0] ?? '', /description/);
    }
  });

  it('disabled: true скрывает кнопку, в том числе встроенную, и освобождает сочетание', () => {
    const { buttons, problems } = bar([{ label: 'сливай', text: 'x', disabled: true }, { label: 'Моя', text: 'м', hotkey: 'Alt+S' }]);
    assert.deepEqual(buttons.map((b) => b.label), ['Сделай PR', 'Мердж', 'Приберись', 'Моя']);
    assert.deepEqual(problems, []);
    const hidden = bar([{ label: 'A', text: 'a', hotkey: 'Alt+S', disabled: true }, { label: 'B', text: 'b', hotkey: 'Alt+S' }]);
    assert.deepEqual([hidden.buttons.filter((b) => b.label === 'A' || b.label === 'B').map((b) => [b.label, b.hotkey]), hidden.problems], [[['B', 'Alt+S']], []]);
  });

  it('disabled не булев - замечание, кнопка остаётся видимой; disabled: false ничего не меняет', () => {
    const bad = parseCommands([{ label: 'A', text: 'a', disabled: 'да' }], true);
    assert.match(bad.problems[0] ?? '', /disabled - true или false/);
    assert.equal(bad.commands[0]?.disabled, undefined);
    assert.deepEqual(parseCommands([{ label: 'A', text: 'a', disabled: false }], true).problems, []);
  });

  it('кнопка, потерявшая сочетание, сохраняет описание', () => {
    const { buttons } = bar([{ label: 'A', text: 'a', hotkey: 'Alt+S', description: 'd' }, { label: 'B', text: 'b', hotkey: 'Alt+S', description: 'e' }]);
    assert.deepEqual(buttons.find((b) => b.label === 'B'), { label: 'B', text: 'b', submit: false, description: 'e' });
  });
});

function service(fail?: string) {
  const saved: unknown[] = [];
  const write = async (value: unknown): Promise<void> => {
    if (fail) throw new Error(fail);
    saved.push(value);
  };
  const buttons = new ButtonsService({
    commands: { read: async () => ({ raw: undefined }), saveCommands: write },
    prompts: { read: async () => ({ raw: undefined }), savePrompts: write },
    project: { read: async () => null, save: async () => undefined },
    mac: true,
    announce: () => undefined,
  });
  return { saved, buttons };
}

describe('Кнопки: запись текстом одного слоя', () => {
  const button = { label: 'A', text: 'a', submit: true };

  it('корректный текст проверяется и пишется массивом', async () => {
    const { saved, buttons } = service();
    assert.deepEqual(await buttons.saveText(JSON.stringify([button]), 'global'), {});
    assert.deepEqual(saved, [[button]]);
  });

  it('не строка, слишком длинный, не JSON и негодная кнопка - ошибка в ответе, запись не вызвана', async () => {
    const { saved, buttons } = service();
    for (const text of [42, null, 'x'.repeat(MAX_COMMANDS_TEXT + 1), '[{', '{}', '[{"label":"A"}]']) {
      assert.ok((await buttons.saveText(text, 'global')).error, String(text).slice(0, 20));
    }
    assert.deepEqual(saved, []);
  });

  it('не JSON, не массив и любая замеченная проблема - отказ с причиной', async () => {
    const { buttons } = service();
    const why = async (text: string): Promise<string> => (await buttons.saveText(text, 'global')).error ?? '';
    assert.match(await why('[{'), /^Не JSON/);
    assert.match(await why('{"a":1}'), /Нужен массив/);
    assert.match(await why('[{"label":"A"}]'), /«A»: запись без text правит кнопку нижнего слоя, а кнопки «A» ниже нет/);
    assert.match(await why('[{"label":"A","text":"a","submt":true}]'), /неизвестное поле submt/);
    assert.match(await why('[{"label":"A","text":"a","hotkey":"Alt+S"},{"label":"B","text":"b","hotkey":"Alt+S"}]'), /уже у кнопки «A»/);
  });

  it('отказ записи хранилища - в ответе, без исключения', async () => {
    assert.deepEqual(await service('диск полон').buttons.saveText('[]', 'global'), { error: 'диск полон' });
  });
});

describe('Промпты кнопок: запись из окна', () => {
  const save = (prompts: unknown) => ({ scope: 'global', commands: [], prompts, base: {} });

  it('проверка повторяется при записи, негодное не пишется, ошибка записи - в ответе', async () => {
    const ok = service();
    assert.deepEqual(await ok.buttons.save(save({ 'mr.ci': { text: 'ок' } })), {});
    assert.deepEqual(ok.saved, [[], { 'mr.ci': { text: 'ок' } }]);

    const bad = service();
    for (const prompts of [5, [], { 'mr.ci': { text: 'x'.repeat(MAX_PROMPTS_TEXT + 1) } }]) {
      assert.deepEqual(await bad.buttons.save(save(prompts)), { error: 'Некорректный текст промптов' });
    }
    assert.match((await bad.buttons.save(save({ 'mr.ci': { text: '-' } }))).error ?? '', /«mr\.ci»/);
    assert.deepEqual(bad.saved, [], 'негодное не записано');

    assert.deepEqual(await service('диск').buttons.save(save({ 'mr.ci': { text: 'ок' } })), { error: 'диск' });
  });
});

describe('Кнопки: файл проекта', () => {
  it('не прочитанный файл (нет доступа) записью кнопок не затирается', async () => {
    const projects = path.resolve(import.meta.dirname, '..', '..', '..', 'code', 'projects');
    using repo = fixtureRepo({});
    const dir = realpathSync(repo.dir);
    await using t = await rig({ extra: [projects], bundled: ['projects'] });
    await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'projects' });
    await t.kernel.run('projects.save', { projects: [{ id: 'p1', name: 'Демо', description: '', repos: [dir] }], lastProjectId: 'p1' });
    const file = path.join(dir, '.cyborg', 'project.json');
    rmSync(file, { force: true });
    mkdirSync(file, { recursive: true });
    const reply = (await t.kernel.run('command-buttons.commands-save', JSON.stringify([{ label: 'A', text: 'a' }]), 'workspace')) as { error?: string };
    assert.match(reply.error ?? '', /не прочитан/);
    assert.ok(statSync(file).isDirectory());
  });
});
