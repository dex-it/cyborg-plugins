// Слой «Проект» и инструменты сессии поверх настоящего `projects`: кнопки ложатся в раздел `commands` файла `.cyborg/project.json` главного репозитория.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fixtureRepo } from '@cyborg-plugins/fixtures';
import { BUTTON_TOOLS } from '../agent-tools.ts';
import { OFF_ITEM, UNDO_ITEM } from '../bar.ts';
import { rig, until } from './kit.ts';

const PROJECTS_DIR = path.resolve(import.meta.dirname, '..', '..', '..', 'code', 'projects');
const fileOf = (dir: string): string => path.join(dir, '.cyborg', 'project.json');
const commandsOf = (dir: string): unknown => (JSON.parse(readFileSync(fileOf(dir), 'utf8')) as { commands?: unknown }).commands;

async function withProject(commands: unknown[] = []) {
  const repo = fixtureRepo({});
  const dir = realpathSync(repo.dir);
  const t = await rig({ commands, extra: [PROJECTS_DIR], bundled: ['projects'] });
  await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'projects' });
  await t.kernel.run('projects.save', { projects: [{ id: 'p1', name: 'Демо', description: '', repos: [dir] }], lastProjectId: 'p1' });
  const tool = t.probe.contracts.all('cyborg.agent-tool', 1)[0]!.impl;
  return {
    ...t,
    dir,
    tool,
    call: (name: string, input: unknown = {}) => tool.call(name, input, { sessionId: 's1' }),
    [Symbol.asyncDispose]: async () => {
      await t[Symbol.asyncDispose]();
      repo[Symbol.dispose]();
    },
  };
}

describe('слой проекта и инструменты сессии', () => {
  it('четыре инструмента; add_button без layer пишет в файл проекта, кнопка на полосе помечена «новая», «Отменить» убирает её', async () => {
    await using t = await withProject();
    assert.deepEqual((await t.tool.tools()).map((s) => s.name), BUTTON_TOOLS);
    const added = await t.call('add_button', { label: 'Деплой', text: 'задеплой', submit: true });
    assert.deepEqual(added, { text: 'Кнопка «Деплой» добавлена в этом проекте.' });
    assert.deepEqual(commandsOf(t.dir), [{ label: 'Деплой', text: 'задеплой', submit: true }]);
    await until('кнопка на полосе', async () => (await t.labels()).includes('Деплой'));
    const state = await t.bar.state('s1');
    assert.equal(state.items.find((i) => i.label === 'Деплой')?.fresh, true);
    assert.equal(state.notice?.text, 'Сессия добавила кнопку «Деплой»');
    const list = JSON.parse((await t.call('list_buttons')).text) as { workspace: string; bar: { label: string; origin: string }[] };
    assert.equal(list.workspace, 'Демо');
    assert.deepEqual(list.bar.map((b) => [b.label, b.origin]), [['Деплой', 'workspace']]);

    await t.bar.press('s1', UNDO_ITEM);
    assert.deepEqual(commandsOf(t.dir), []);
    await until('кнопка ушла', async () => !(await t.labels()).includes('Деплой'));
  });

  it('«Сохранить как кнопку…» при выбранном проекте открывает форму в слое проекта (FR-12011), {branch} предложенной раскрывается (FR-12003)', async () => {
    await using t = await withProject([{ label: 'Общая', text: 'о' }]);
    await until('проект прочитан', async () => (await t.bar.state('s1')).items.some((i) => i.menu?.some((c) => c.id.startsWith(OFF_ITEM))));
    const before = readFileSync(fileOf(t.dir), 'utf8');
    await t.bar.draft!({ label: 'Пуш', text: 'пуш', submit: false });
    await until('окно', () => t.kernel.modalFor('command-buttons', 'buttons') !== undefined);
    assert.deepEqual((t.kernel.modalFor('command-buttons', 'buttons')!.data as { request: unknown }).request, { layer: 'workspace', place: 'bar', draft: { label: 'Пуш', text: 'пуш', submit: false } });
    assert.equal(readFileSync(fileOf(t.dir), 'utf8'), before);
    t.kernel.closeModal('command-buttons', 'buttons', null);
    assert.deepEqual(await t.bar.expand!('s1', 'без подстановок {x}'), { text: 'без подстановок {x}' });
    assert.deepEqual(await t.bar.expand!('s1', 'закрой {task}'), { reason: '{task}: сессия начата не из задачи' });
  });

  it('отказ инструмента называет причину и файл проекта не меняет', async () => {
    await using t = await withProject();
    const before = readFileSync(fileOf(t.dir), 'utf8');
    const refused = await t.call('add_button', { label: 'Опасная', text: '!rm -rf /' });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /«Опасная», text: реплика не может начинаться с «!»/);
    assert.equal(readFileSync(fileOf(t.dir), 'utf8'), before);
  });

  it('меню общей кнопки: «Выключить в этом проекте» пишет файл проекта, общий набор не тронут', async () => {
    await using t = await withProject([{ label: 'Общая', text: 'о' }]);
    await until('набор прочитан', async () => (await t.bar.state('s1')).items.find((i) => i.label === 'Общая')?.menu?.length === 2);
    await t.bar.press('s1', `${OFF_ITEM}Общая`);
    assert.deepEqual(commandsOf(t.dir), [{ label: 'Общая', disabled: true }]);
    await until('кнопка выключена', async () => !(await t.labels()).includes('Общая'));
    assert.deepEqual(JSON.parse(readFileSync(path.join(t.dataDir, 'commands.json'), 'utf8')), [{ label: 'Общая', text: 'о' }]);
  });

  it('окно получает имя и id проекта; негодный файл проекта - замечанием, запись отказывает и не затирает его', async () => {
    await using t = await withProject();
    const load = () => t.kernel.run('command-buttons.commands-load') as Promise<{ projectName: string | null; projectId?: string; workspaceProblem?: string }>;
    assert.deepEqual([(await load()).projectName, (await load()).projectId], ['Демо', 'p1']);
    writeFileSync(fileOf(t.dir), '{битый');
    assert.match((await load()).workspaceProblem ?? '', /не разобран/);
    const refused = await t.call('add_button', { label: 'Х', text: 'х' });
    assert.equal(refused.isError, true);
    assert.equal(readFileSync(fileOf(t.dir), 'utf8'), '{битый');
  });
});

// Блоки «ProjectStore: кнопки команд слоя проекта» из commands-store.test.ts ai-cyborg. Чтение слоя из поля `commands` файла воркспейса и запись прежних
// кнопок при сохранении проектов не переносятся: прежних форматов нет (решение 7).
describe('ProjectStore: кнопки команд слоя проекта', () => {
  const button = { label: 'A', text: 'a', submit: true };
  const save = (t: Awaited<ReturnType<typeof withProject>>) => t.kernel.run('command-buttons.commands-save', JSON.stringify([button]), 'workspace') as Promise<{ error?: string }>;

  it('нет проекта - слой недоступен: undefined, запись отказывает', async () => {
    await using t = await rig({ extra: [PROJECTS_DIR], bundled: ['projects'] });
    await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'projects' });
    assert.equal(((await t.kernel.run('command-buttons.commands-load')) as { workspace?: unknown }).workspace, undefined);
    assert.deepEqual(await t.kernel.run('command-buttons.commands-save', JSON.stringify([button]), 'workspace'), { error: 'Проект не выбран' });
  });

  it('запись кнопок создаёт файл проекта в главном репозитории с общими полями проекта', async () => {
    await using t = await withProject();
    rmSync(path.join(t.dir, '.cyborg'), { recursive: true, force: true });
    assert.equal(existsSync(fileOf(t.dir)), false);
    assert.deepEqual(await save(t), {});
    const written = JSON.parse(readFileSync(fileOf(t.dir), 'utf8')) as Record<string, unknown>;
    assert.deepEqual([written.version, written.name, written.commands], [1, 'Демо', [button]]);
  });

  const load = async (t: Awaited<ReturnType<typeof withProject>>) => ((await t.kernel.run('command-buttons.commands-load')) as { workspace?: unknown }).workspace;

  it('нет файла или поля - undefined; поле читается как записано', async () => {
    await using t = await withProject();
    rmSync(path.join(t.dir, '.cyborg'), { recursive: true, force: true });
    assert.equal(await load(t), undefined);
    mkdirSync(path.join(t.dir, '.cyborg'));
    writeFileSync(fileOf(t.dir), JSON.stringify({ version: 1, name: 'Демо' }));
    assert.equal(await load(t), undefined);
    writeFileSync(fileOf(t.dir), JSON.stringify({ version: 1, name: 'Демо', commands: [button] }));
    assert.deepEqual(await load(t), [button]);
  });

  it('saveCommands пишет только commands: проекты и чужие поля остаются', async () => {
    await using t = await withProject();
    const before = { version: 1, name: 'Демо', description: '', note: 'x' };
    writeFileSync(fileOf(t.dir), JSON.stringify(before));
    await save(t);
    assert.deepEqual(JSON.parse(readFileSync(fileOf(t.dir), 'utf8')), { ...before, commands: [button] });
  });

  it('повреждённый файл не затирается записью кнопок', async () => {
    await using t = await withProject();
    writeFileSync(fileOf(t.dir), '{oops');
    assert.match((await save(t)).error ?? '', /не разобран.*кнопки записаны не были/);
    assert.equal(readFileSync(fileOf(t.dir), 'utf8'), '{oops');
    writeFileSync(fileOf(t.dir), '[1]');
    assert.match((await save(t)).error ?? '', /нужен объект/);
    assert.equal(readFileSync(fileOf(t.dir), 'utf8'), '[1]');
  });

  it('сохранение проектов не теряет кнопки', async () => {
    await using t = await withProject();
    assert.deepEqual(await save(t), {});
    await t.kernel.run('projects.save', { projects: [{ id: 'p1', name: 'Новое имя', description: '', repos: [t.dir] }], lastProjectId: 'p1' });
    assert.deepEqual(commandsOf(t.dir), [button]);
    assert.equal(((await t.kernel.run('projects.load')) as { projects: unknown[] }).projects.length, 1);
    await until('имя проекта дошло', async () => ((await t.kernel.run('command-buttons.commands-load')) as { projectName: string }).projectName === 'Новое имя');
  });
});
