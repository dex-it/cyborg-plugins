// Перенос test/buttons-service.test.ts ai-cyborg (0406ec7): служба стала асинхронной, вызвавшую сессию называет её id, слой проекта берётся
// у `cyborg.projects` по id проекта. Имена тестов и утверждения прежние.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './legacy-commands.ts';
import { ButtonsService, type ButtonsNotice } from '../service.ts';

function rig(opts: { workspace?: boolean; global?: unknown; ws?: unknown; prompts?: unknown; promptsProblem?: string } = {}) {
  const files = { global: opts.global, ws: opts.ws, prompts: opts.prompts };
  const writes: string[] = [];
  const notices: ButtonsNotice[] = [];
  const open = opts.workspace !== false;
  const service = new ButtonsService({
    commands: { read: async () => ({ raw: files.global }), saveCommands: async (c) => { files.global = c; writes.push('global'); } },
    prompts: { read: async () => ({ raw: files.prompts, ...(opts.promptsProblem ? { problem: opts.promptsProblem } : {}) }), savePrompts: async (p) => { files.prompts = p; writes.push('prompts'); } },
    project: { read: async () => (open ? { id: 'p', name: 'WS', commands: files.ws } : null), save: async (_id, c) => { files.ws = c; writes.push('ws'); } },
    mac: false,
    announce: (_session, notice) => notices.push(notice),
  });
  return { files, writes, notices, service };
}
const rejects = (call: Promise<unknown>, re: RegExp) => assert.rejects(call, (e: Error) => re.test(e.message), String(re));

describe('Кнопки: запись из окна', () => {
  it('слой общих меняет commands.json и не трогает воркспейс', async () => {
    const r = rig({ ws: [{ label: 'Мой', text: 'м' }] });
    assert.deepEqual(await r.service.save({ scope: 'global', commands: [{ label: 'Деплой', text: 'д' }], base: { commands: undefined } }), {});
    assert.deepEqual(r.files.global, [{ label: 'Деплой', text: 'д' }]);
    assert.deepEqual(r.writes, ['global']);
  });

  it('слой воркспейса пишет только поле commands и сжимает копии', async () => {
    const r = rig();
    const copy = { label: 'Сливай', text: 'сливай', submit: true, hotkey: 'F1', description: 'Фраза «сливай»: слить PR текущей ветки.' };
    assert.deepEqual(await r.service.save({ scope: 'workspace', commands: [copy, { label: 'Мердж', hotkey: 'Alt+M' }], base: { commands: undefined } }), {});
    assert.deepEqual(r.files.ws, [{ label: 'Мердж', hotkey: 'Alt+M' }]);
    assert.deepEqual(r.writes, ['ws']);
  });

  it('отказ: файлы не меняются, причина у кнопки и поля', async () => {
    const r = rig();
    const reply = await r.service.save({ scope: 'workspace', commands: [{ label: 'A', text: 'a', hotkey: 'Ctrl+C' }], base: { commands: undefined } });
    assert.ok(reply.error);
    assert.deepEqual([reply.issues?.[0].label, reply.issues?.[0].field], ['A', 'hotkey']);
    assert.deepEqual(r.writes, []);
  });

  it('без воркспейса слой воркспейса отказывает; промпты в слое воркспейса - тоже', async () => {
    const none = rig({ workspace: false });
    assert.match((await none.service.save({ scope: 'workspace', commands: [], base: {} })).error ?? '', /Проект не выбран/);
    const r = rig();
    assert.ok((await r.service.save({ scope: 'workspace', commands: [], prompts: {}, base: {} })).error);
    assert.match((await r.service.save({ scope: 'other', commands: [], base: {} })).error ?? '', /Неизвестный набор/);
    assert.match((await r.service.save('x')).error ?? '', /Некорректный запрос/);
  });

  it('файл изменили снаружи после открытия окна: отказ, файл не затёрт', async () => {
    const r = rig({ global: [{ label: 'Внешняя', text: 'в' }] });
    const reply = await r.service.save({ scope: 'global', commands: [], base: { commands: [] } });
    assert.match(reply.error ?? '', /изменились на диске/);
    assert.deepEqual(r.files.global, [{ label: 'Внешняя', text: 'в' }]);
  });

  it('своя кнопка запуска пишется в prompts.json, промпт как встроенный не пишется', async () => {
    const r = rig();
    const prompts = { buttons: [{ place: 'mr', label: 'Объясни', text: 'объясни {mr_url}' }] };
    assert.deepEqual(await r.service.save({ scope: 'global', commands: [], prompts, base: { commands: undefined, prompts: undefined } }), {});
    assert.deepEqual(r.files.prompts, prompts);
    const bad = await r.service.save({ scope: 'global', commands: [], prompts: { buttons: [{ place: 'task', label: 'Х', text: 'см {mr_url}' }] }, base: { commands: [], prompts: prompts } });
    assert.match(bad.error ?? '', /неизвестная подстановка \{mr_url\}/);
    assert.deepEqual(r.files.prompts, prompts);
  });
});

describe('Кнопки: инструменты сессии', () => {
  it('add_button по умолчанию пишет в воркспейс, с layer all - в общие; уведомление и «забрала у»', async () => {
    const r = rig();
    const text = await r.service.add('s1', { label: 'Деплой', text: 'задеплой', hotkey: 'F2' });
    assert.deepEqual(r.files.ws, [{ label: 'Деплой', text: 'задеплой', hotkey: 'F2' }]);
    assert.match(text, /забрано у «Сделай PR»/);
    assert.deepEqual([r.notices[0].verb, r.notices[0].label, r.notices[0].took, r.notices[0].hotkey], ['added', 'Деплой', ['Сделай PR'], 'F2']);
    await r.service.add('s1', { label: 'Общая', text: 'о', layer: 'all' });
    assert.deepEqual(r.files.global, [{ label: 'Общая', text: 'о' }]);
  });

  it('отказ называет кнопку и поле, файлы не меняются', async () => {
    const r = rig();
    await rejects(r.service.add('s1', { label: 'А', text: 'а', hotkey: 'Ctrl+C' }), /«А», hotkey/);
    await rejects(r.service.add('s1', { label: 'А', text: 'а', zzz: 1 }), /лишние поля/);
    await rejects(r.service.add('s1', { label: 'А', text: 'а', layer: 'project' }), /layer - workspace или all/);
    assert.deepEqual(r.writes, []);
  });

  it('занятая подпись у add_button - отказ с подсказкой про update_button', async () => {
    const r = rig();
    await rejects(r.service.add('s1', { label: 'сливай', text: 'x' }), /update_button/);
  });

  it('фильтры: «!» отвергается, «/» пишется без Enter и ответ об этом говорит', async () => {
    const r = rig();
    await rejects(r.service.add('s1', { label: 'Опасная', text: '!rm -rf' }), /«!»/);
    await rejects(r.service.update('s1', { label: 'Сливай', text: ' !x' }), /«!»/);
    assert.deepEqual(r.writes, []);
    const said = await r.service.add('s1', { label: 'Компакт', text: '/compact', submit: true });
    assert.match(said, /Enter нажмите сами/);
    assert.deepEqual(r.files.ws, [{ label: 'Компакт', text: '/compact' }]);
  });

  it('фильтры инструментов строже предложений: «#» у полосы общего набора без Enter, в проекте и у кнопки запуска - отказ', async () => {
    const r = rig();
    const said = await r.service.add('s1', { label: 'Память', text: '# запомни', submit: true, layer: 'all' });
    assert.match(said, /«#»/);
    assert.deepEqual(r.files.global, [{ label: 'Память', text: '# запомни' }]);
    await rejects(r.service.add('s1', { label: 'Проектная', text: '# запомни' }), /из файла проекта/);
    assert.equal(r.files.ws, undefined);
    await rejects(r.service.add('s1', { place: 'mr', label: 'Решётка', text: '#x {mr_url}', layer: 'all' }), /«#»/);
    await rejects(r.service.add('s1', { place: 'mr', label: 'Шелл', text: '!x {mr_url}', layer: 'all' }), /«!»/);
  });

  it('update_button у встроенной пишет частичную запись; ответ называет «только вставить»', async () => {
    const r = rig({ global: [{ label: 'Мердж', text: 'T', submit: true }] });
    const said = await r.service.update('s1', { label: 'Мердж', text: 'T2' });
    assert.deepEqual(r.files.ws, [{ label: 'Мердж', text: 'T2' }]);
    assert.match(said, /только вставляет/);
    await r.service.update('s1', { label: 'Приберись', description: 'д' });
    assert.deepEqual(r.files.ws, [{ label: 'Мердж', text: 'T2' }, { label: 'Приберись', description: 'д' }]);
    await r.service.update('s1', { label: 'Сливай', hotkey: null });
    assert.deepEqual((r.files.ws as { label: string }[]).find((e) => e.label === 'Сливай'), { label: 'Сливай', hotkey: null });
  });

  it('update_button new_label у встроенной - отказ; своя кнопка переименовывается', async () => {
    const r = rig();
    await rejects(r.service.update('s1', { label: 'Сливай', new_label: 'Х' }), /подпись унаследованной кнопки не меняется/);
    await r.service.add('s1', { label: 'Своя', text: 'с' });
    await r.service.update('s1', { label: 'Своя', new_label: 'Другая' });
    assert.deepEqual(r.files.ws, [{ label: 'Другая', text: 'с' }]);
  });

  it('disable_button выключает и включает в слое; в воркспейсе включает выключенную в общих', async () => {
    const r = rig({ global: [{ label: 'Сливай', disabled: true }] });
    await r.service.disable('s1', { label: 'Приберись' });
    assert.deepEqual(r.files.ws, [{ label: 'Приберись', disabled: true }]);
    await r.service.disable('s1', { label: 'Сливай', disabled: false });
    assert.deepEqual(r.files.ws, [{ label: 'Сливай', disabled: false }, { label: 'Приберись', disabled: true }]);
    await r.service.disable('s1', { label: 'Приберись', disabled: false });
    assert.deepEqual(r.files.ws, [{ label: 'Сливай', disabled: false }]);
    assert.equal(r.notices.at(-1)?.verb, 'enabled');
  });

  it('кнопки запуска: только в общем слое; встроенные не выключаются', async () => {
    const r = rig();
    await rejects(r.service.add('s1', { place: 'mr', label: 'Объясни', text: 'объясни {mr_url}' }), /layer: "all"/);
    await r.service.add('s1', { place: 'mr', label: 'Объясни', text: 'объясни {mr_url}', layer: 'all' });
    assert.deepEqual(r.files.prompts, { buttons: [{ place: 'mr', label: 'Объясни', text: 'объясни {mr_url}' }] });
    await rejects(r.service.disable('s1', { place: 'mr', label: 'Ревью', layer: 'all' }), /не выключаются/);
    await rejects(r.service.add('s1', { place: 'task', label: 'Х', text: '{mr_url}', layer: 'all' }), /неизвестная подстановка/);
    await r.service.update('s1', { place: 'mr', label: 'Ревью', text: 'сделай ревью {mr_url}', layer: 'all' });
    assert.equal((r.files.prompts as unknown as Record<string, { text: string }>)['mr.review'].text, 'сделай ревью {mr_url}');
    await r.service.disable('s1', { place: 'mr', label: 'Объясни', layer: 'all' });
    assert.equal(((r.files.prompts as { buttons: { disabled?: boolean }[] }).buttons[0]).disabled, true);
  });

  it('list_buttons отдаёт четыре места, выключенные и изменённые в воркспейсе', async () => {
    const r = rig({ ws: [{ label: 'Сливай', disabled: true }, { label: 'Мердж', description: 'д' }] });
    const list = JSON.parse(await r.service.list());
    assert.deepEqual(Object.keys(list).filter((k) => ['bar', 'mr', 'task', 'jira'].includes(k)), ['bar', 'mr', 'task', 'jira']);
    const sliv = list.bar.find((b: { label: string }) => b.label === 'Сливай');
    assert.equal(sliv.disabled, true);
    assert.deepEqual(list.bar.find((b: { label: string }) => b.label === 'Мердж').changed_in, ['workspace']);
    assert.equal(list.mr[0].label, 'Ревью');
  });
});

describe('Кнопки: отмена вызова', () => {
  it('возвращает слой к состоянию до вызова', async () => {
    const r = rig({ ws: [{ label: 'Старая', text: 'с' }] });
    await r.service.add('s1', { label: 'Деплой', text: 'д' });
    assert.deepEqual(await r.service.undo(r.notices[0].undo), {});
    assert.deepEqual(r.files.ws, [{ label: 'Старая', text: 'с' }]);
    assert.match((await r.service.undo(r.notices[0].undo)).error ?? '', /Уже отменено/);
  });

  it('не трогает правки других кнопок, сделанные после вызова', async () => {
    const r = rig();
    await r.service.add('s1', { label: 'Деплой', text: 'д' });
    await r.service.add('s1', { label: 'Другая', text: 'д2' });
    assert.deepEqual(await r.service.undo(r.notices[0].undo), {});
    assert.deepEqual(r.files.ws, [{ label: 'Другая', text: 'д2' }]);
  });

  it('отказывает, если ту же кнопку изменили после вызова', async () => {
    const r = rig();
    await r.service.add('s1', { label: 'Деплой', text: 'д' });
    await r.service.update('s1', { label: 'Деплой', text: 'новый' });
    assert.match((await r.service.undo(r.notices[0].undo)).error ?? '', /изменили после вызова/);
    assert.deepEqual(r.files.ws, [{ label: 'Деплой', text: 'новый' }]);
  });

  it('возвращает изменённую встроенную и выключенную кнопку; отмена добавления кнопки запуска', async () => {
    const r = rig();
    await r.service.disable('s1', { label: 'Сливай' });
    await r.service.undo(r.notices[0].undo);
    assert.deepEqual(r.files.ws, []);
    await r.service.add('s1', { place: 'jira', label: 'Х', text: 'x {jira_key}', layer: 'all' });
    await r.service.undo(r.notices[1].undo);
    assert.deepEqual(r.files.prompts, {});
    assert.match((await r.service.undo(999)).error ?? '', /журнал/);
  });
});

describe('Кнопки: сброс полей кнопок запуска', () => {
  it('reset по одному полю возвращает встроенное значение и не трогает второе', async () => {
    const r = rig({ prompts: { 'mr.review': { text: 'мой {mr_url}', description: 'моё' } } });
    await r.service.update('s1', { place: 'mr', label: 'Ревью', layer: 'all', reset: ['text'] });
    assert.deepEqual(r.files.prompts, { 'mr.review': { text: '/dex-auto:auto review {mr_url}', description: 'моё' } });
    await r.service.update('s1', { place: 'mr', label: 'Ревью', layer: 'all', reset: ['description'] });
    assert.deepEqual(r.files.prompts, {});
  });

  it('у своей кнопки запуска reset description исполняется, reset text - отказ с причиной', async () => {
    const r = rig({ prompts: { buttons: [{ place: 'mr', label: 'Своя', text: 'с {mr_url}', description: 'dd' }] } });
    await rejects(r.service.update('s1', { place: 'mr', label: 'Своя', layer: 'all', reset: ['text'] }), /нет нижнего слоя/);
    await r.service.update('s1', { place: 'mr', label: 'Своя', layer: 'all', reset: ['description'] });
    assert.deepEqual(r.files.prompts, { buttons: [{ place: 'mr', label: 'Своя', text: 'с {mr_url}' }] });
  });
});

describe('Кнопки: сбой prompts.json не мешает полосе', () => {
  const broken = { promptsProblem: 'Файл промптов не разобран' };

  it('сохранение полосы воркспейса и add_button для полосы проходят, кнопки запуска отказывают', async () => {
    const r = rig(broken);
    assert.deepEqual(await r.service.save({ scope: 'workspace', commands: [{ label: 'Н', text: 'н' }], base: { commands: undefined } }), {});
    await r.service.add('s1', { label: 'Новая', text: 'n' });
    await r.service.disable('s1', { label: 'Сливай' });
    assert.equal((r.files.ws as unknown[]).length, 3);
    await rejects(r.service.add('s1', { place: 'mr', label: 'Х', text: 'x', layer: 'all' }), /не разобран/);
  });
});

describe('Кнопки: происхождение кнопок запуска', () => {
  it('встроенная «Ревью» с правкой в prompts.json остаётся встроенной, правка названа в changed_in', async () => {
    const r = rig({ prompts: { 'mr.review': { text: 'мой {mr_url}' } } });
    const mr = (JSON.parse(await r.service.list()) as { mr: { label: string; origin: string; changed_in?: string[] }[] }).mr[0];
    assert.deepEqual([mr.label, mr.origin, mr.changed_in], ['Ревью', 'builtin', ['all']]);
  });

  it('реплика с «!» у кнопки запуска отвергается тем же фильтром, что у полосы', async () => {
    const r = rig();
    await rejects(r.service.add('s1', { place: 'mr', label: 'Х', text: '!ls {mr_url}', layer: 'all' }), /«!»/);
  });
});

describe('Кнопки: слой проекта по id', () => {
  const two = () => {
    const files: Record<string, unknown> = { a: undefined, b: undefined };
    let selected = 'a';
    const notices: ButtonsNotice[] = [];
    const service = new ButtonsService({
      commands: { read: async () => ({ raw: undefined }), saveCommands: async () => undefined },
      prompts: { read: async () => ({ raw: undefined }), savePrompts: async () => undefined },
      project: { read: async (id) => ({ id: id ?? selected, name: id ?? selected, commands: files[id ?? selected] }), save: async (id, c) => void (files[id] = c) },
      mac: false,
      announce: (_session, notice) => notices.push(notice),
    });
    return { files, notices, service, select: (id: string) => void (selected = id) };
  };

  it('отмена пишет в проект вызова, даже если выбран уже другой', async () => {
    const r = two();
    await r.service.add('s1', { label: 'Деплой', text: 'д' });
    r.select('b');
    assert.deepEqual(await r.service.undo(r.notices[0]!.undo), {});
    assert.deepEqual(r.files, { a: [], b: undefined });
  });

  it('окно, открытое на другом проекте, не пишет в выбранный', async () => {
    const r = two();
    r.select('b');
    assert.match((await r.service.save({ scope: 'workspace', commands: [], base: { commands: undefined, project: 'a' } })).error ?? '', /Выбран другой проект/);
    assert.equal(r.files.b, undefined);
  });

  it('негодный файл проекта: инструмент и окно отказывают с причиной, записи нет', async () => {
    const writes: unknown[] = [];
    const service = new ButtonsService({
      commands: { read: async () => ({ raw: undefined }), saveCommands: async () => undefined },
      prompts: { read: async () => ({ raw: undefined }), savePrompts: async () => undefined },
      project: { read: async () => ({ id: 'p', name: 'P', commands: undefined, problem: 'Файл проекта не разобран' }), save: async (_id, c) => void writes.push(c) },
      mac: false,
    });
    await rejects(service.add('s1', { label: 'а', text: 'а' }), /не разобран/);
    assert.match((await service.save({ scope: 'workspace', commands: [], base: { commands: undefined } })).error ?? '', /не разобран/);
    assert.deepEqual(writes, []);
  });
});
