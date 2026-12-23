// Файл проекта `.cyborg/project.json` на настоящем ядре: перенос test/project-config.test.ts ai-cyborg (0406ec7, PR #133) без случаев прежних форматов
// (поле `commands` файла воркспейса и `<воркспейс>.actions.json` не читаются: решение D-00 о чистом листе). Источники и Jira здесь - подставной поставщик секции
// с `fileFields`; с настоящим `trackers` - в test/project-file.test.ts того плагина. Разделы `commands` и `actions` читает и пишет подставной потребитель `cyborg.projects` 1.1.

import assert from 'node:assert/strict';
import { lstat, mkdir, readdir, readFile, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { InlinePlugin } from '@cyborg-harness/testing';
import { sandbox } from '@cyborg-harness/testing';
import type { PluginContext, Remote } from '@cyborg-harness/contracts';
import type { ProjectsChange, ProjectsV11 } from '@cyborg-plugins/contracts';
import type { LoadReply } from '../index.ts';
import { mainRepoOf, projectFileOf } from '../project-file.ts';
import { rig, type Rig, type RigOptions } from './kit.ts';

const manifest = (id: string, extra: Record<string, unknown>): Record<string, unknown> => ({ id, version: '1.0.0', engines: { cyborg: '^1' }, ...extra });

/** Потребитель `cyborg.projects` 1.1: так же берут файл проекта `command-buttons` и паспорт. */
function consumer() {
  const events: ProjectsChange[] = [];
  const plugin: InlinePlugin = {
    manifest: manifest('buttons', { requires: { 'cyborg.projects': '^1.1' }, commands: { 'buttons.file': { args: ['string'] }, 'buttons.write': { args: ['string', 'any'] }, 'buttons.main': { args: ['string'] }, 'buttons.mark': { args: ['string'] } } }),
    module: {
      activate(ctx: PluginContext) {
        const projects = (): Remote<ProjectsV11> => ctx.contracts.get('cyborg.projects', 1) as Remote<ProjectsV11>;
        void projects().onChange((change) => void events.push(change));
        ctx.commands.register('buttons.file', (id) => projects().projectFile(String(id)));
        ctx.commands.register('buttons.write', (id, patch) => projects().writeProjectFile(String(id), patch as Record<string, unknown>));
        ctx.commands.register('buttons.main', (id) => projects().mainRepo(String(id)));
        ctx.commands.register('buttons.mark', (id) => projects().markedRepo(String(id)));
        return undefined;
      },
    },
  };
  return { plugin, events };
}

type Flags = { github: boolean; gitlab: boolean; jira?: string[] };

/** Поставщик секции с общими для команды значениями (место `trackers`): значения в памяти, `fileFields` кладёт их в ключи `trackers` и `jira`. */
function teamSources(): InlinePlugin {
  const saved = new Map<string, Flags>();
  return {
    manifest: manifest('trackers', { provides: { 'cyborg.project-settings': '1.1' } }),
    module: {
      activate(ctx: PluginContext) {
        const impl = {
          section: async () => ({ id: 'trackers', title: 'Источники задач', fields: [] }),
          load: async (id: string | null) => saved.get(id ?? '') ?? { github: false, gitlab: false },
          validate: async () => [],
          save: async (id: string, values: Readonly<Record<string, unknown>>) => void saved.set(id, values as Flags),
          onChange: () => ({ dispose() {} }),
          fileFields: async (values: Readonly<Record<string, unknown>>) => ({
            trackers: { github: values.github === true, gitlab: values.gitlab === true },
            jira: Array.isArray(values.jira) ? { enabled: true, projects: values.jira } : null,
            name: 'чужой ключ поставщика не берётся',
          }),
        };
        ctx.contracts.provide('cyborg.project-settings', '1.1', impl);
        return undefined;
      },
    },
  };
}

const record = (id: string, repos: string[], name = id.toUpperCase()) => ({ id, name, description: '', repos });

interface World extends AsyncDisposable {
  readonly t: Rig;
  readonly a: string;
  readonly b: string;
  readonly events: ProjectsChange[];
  load(): Promise<LoadReply>;
  save(projects: ReturnType<typeof record>[], last?: string | null, settings?: Record<string, unknown>): Promise<LoadReply>;
}

type Seed = (a: string, b: string) => { projects?: ReturnType<typeof record>[]; last?: string; mains?: Record<string, string>; before?: () => Promise<unknown> };

async function world(seed: Seed = () => ({}), options: RigOptions = {}): Promise<World> {
  const box = await sandbox('project-config-');
  const [a, b] = [box.path('a'), box.path('b')];
  await mkdir(a, { recursive: true });
  await mkdir(b, { recursive: true });
  const { projects, last, mains, before } = seed(a, b);
  await before?.();
  const probe = consumer();
  const t = await rig({
    box,
    // Слой пользователя: корни этих проектов человек уже подтвердил (в приложении - выбором каталога, ядро хранит его между запусками).
    ...(projects && { userConfig: { projects: { $version: 1, items: projects } } }),
    ...((last !== undefined || mains) && { state: { projects: { $version: 1, lastProjectId: last ?? null, ...(mains && { mains }) } } }),
    extra: [teamSources(), probe.plugin],
    ...options,
  });
  await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'projects' });
  return {
    t,
    a,
    b,
    events: probe.events,
    load: async () => (await t.kernel.run('projects.load')) as LoadReply,
    save: async (list, lastId = list[0]?.id ?? null, settings) => (await t.kernel.run('projects.save', { projects: list, lastProjectId: lastId, ...(settings && { settings }) })) as LoadReply,
    [Symbol.asyncDispose]: async () => {
      await t[Symbol.asyncDispose]();
      await box[Symbol.asyncDispose]();
    },
  };
}

const json = async (repo: string): Promise<Record<string, unknown>> => JSON.parse(await readFile(projectFileOf(repo), 'utf8')) as Record<string, unknown>;
const exists = (file: string): Promise<boolean> => lstat(file).then(() => true, () => false);
const seedFile = async (repo: string, text: string): Promise<void> => {
  await mkdir(path.join(repo, '.cyborg'), { recursive: true });
  await writeFile(projectFileOf(repo), text);
};
const recordsOf = (w: World): { name: string }[] => ((w.t.store.docs.get('workspace')?.projects ?? {}) as { items?: { name: string }[] }).items ?? [];
const fileOf = (w: World, id: string): Promise<{ file: string | null; shared: boolean; problem?: string; [key: string]: unknown }> => w.t.kernel.run('buttons.file', id) as never;
const write = (w: World, id: string, patch: Record<string, unknown>): Promise<unknown> => w.t.kernel.run('buttons.write', id, patch);

describe('главный репозиторий', () => {
  it('отметка, если входит в repos, иначе первый', () => {
    const mains = { p: '/b', q: '/чужой' };
    assert.equal(mainRepoOf({ id: 'p', repos: ['/a', '/b'] }, mains), '/b');
    assert.equal(mainRepoOf({ id: 'q', repos: ['/a', '/b'] }, mains), '/a');
    assert.equal(mainRepoOf({ id: 'p', repos: ['/a', '/b'] }, {}), '/a');
    assert.equal(mainRepoOf({ id: 'p', repos: [] }, mains), null);
    assert.equal(mainRepoOf({ id: 'toString', repos: ['/a'] }, {}), '/a');
  });

  it('отметку ставит команда projects.set-main: в репозитории ничего не пишется, потребители узнают о перемене, отметка переживает перезапуск', async () => {
    await using w = await world((a, b) => ({ projects: [record('p', [a, b])] }));
    assert.equal(await w.t.kernel.run('buttons.main', 'p'), w.a);
    assert.equal(await w.t.kernel.run('buttons.mark', 'p'), null);
    assert.equal(await w.t.kernel.run('projects.set-main', 'p', w.b), w.b);
    assert.equal(await w.t.kernel.run('buttons.main', 'p'), w.b);
    assert.equal(await w.t.kernel.run('buttons.mark', 'p'), w.b);
    assert.deepEqual(w.events, [{ type: 'updated', projectId: 'p' }]);
    assert.equal(await exists(path.join(w.a, '.cyborg')), false);
    assert.equal(await exists(path.join(w.b, '.cyborg')), false);
    assert.deepEqual(w.t.state.docs.get('workspace')?.projects, { $version: 1, lastProjectId: null, mains: { p: w.b } });
    await assert.rejects(w.t.kernel.run('projects.set-main', 'p', '/чужой'), /Репозитория нет в проекте/);
    await assert.rejects(w.t.kernel.run('projects.set-main', 'нет', w.a), /Проекта нет/);
    assert.equal(await w.t.kernel.run('projects.set-main', 'p', ''), w.a);
    assert.equal(await w.t.kernel.run('buttons.main', 'нет'), null);
  });

  it('проект с несколькими репозиториями: файл в репозитории с отметкой; отметка удалённого проекта убирается', async () => {
    await using w = await world((_a, b) => ({ mains: { p: b } }));
    await w.save([record('p', [w.a, w.b])]);
    assert.equal(await exists(projectFileOf(w.a)), false);
    assert.equal((await json(w.b)).name, 'P');
    await w.t.kernel.run('projects.remove', 'p');
    assert.deepEqual(w.t.state.docs.get('workspace')?.projects, { $version: 1, lastProjectId: null });
  });
});

describe('файл проекта .cyborg/project.json: общие поля', () => {
  it('поля файла проекта перекрывают запись воркспейса, прочие поля записи остаются', async () => {
    await using w = await world((a) => ({
      projects: [record('p', [a], 'Старое')],
      last: 'p',
      before: () => seedFile(a, JSON.stringify({ version: 1, name: 'Новое', description: 'о', trackers: { github: true, gitlab: false }, jira: { enabled: true, projects: ['ab'] } })),
    }));
    const [p] = (await w.load()).projects;
    assert.equal(p?.name, 'Новое');
    assert.equal(p?.description, 'о');
    assert.deepEqual(p?.repos, [w.a]);
    const file = await fileOf(w, 'p');
    assert.deepEqual(file.trackers, { github: true, gitlab: false });
    assert.deepEqual(file.jira, { enabled: true, projects: ['ab'] });
    assert.equal(file.file, projectFileOf(w.a));
    const form = (await w.t.kernel.run('projects.form', 'p')) as { project: { name: string } };
    assert.equal(form.project.name, 'Новое');
  });

  for (const [what, text, reason] of [
    ['не разобран', '{oops', /не разобран/],
    ['не объект', '[1]', /нужен объект/],
    ['чужой версии', '{"version": 2, "name": "Файл"}', /версия 2 не поддерживается/],
  ] as const) {
    it(`негодный файл проекта (${what}): проект из записи воркспейса, замечание видно, загрузка не падает, файл не затирается`, async () => {
      await using w = await world((a) => ({ projects: [record('p', [a], 'Запись')], before: () => seedFile(a, text) }));
      const loaded = await w.load();
      assert.equal(loaded.projects[0]?.name, 'Запись');
      assert.equal(loaded.problem?.kind, 'file');
      assert.match(loaded.problem?.text ?? '', reason);
      await w.save([record('p', [w.a], 'Иное')]);
      await assert.rejects(write(w, 'p', { commands: [] }), /исправьте его, запись не выполнена/);
      assert.equal(await readFile(projectFileOf(w.a), 'utf8'), text);
      assert.equal(recordsOf(w)[0]?.name, 'Иное');
    });
  }

  it('выбор проекта (смена lastProjectId) не создаёт и не меняет файл проекта ни в одном репозитории', async () => {
    await using w = await world((a, b) => ({ projects: [record('p', [a]), record('q', [b])], last: 'p' }));
    const { projects } = await w.load();
    const same = projects.map((p) => ({ ...p, repos: [...p.repos] }));
    await w.save(same, 'q');
    await w.t.kernel.run('projects.select', 'p');
    await w.save(same, 'p');
    assert.equal(await exists(path.join(w.a, '.cyborg')), false);
    assert.equal(await exists(path.join(w.b, '.cyborg')), false);
    assert.deepEqual(w.t.state.docs.get('workspace')?.projects, { $version: 1, lastProjectId: 'p' });
  });

  it('плагину не из поставки запись файла проекта отклоняется (bundledOnly), чтение доступно', async () => {
    let stranger: PluginContext | undefined;
    const plugin: InlinePlugin = {
      manifest: manifest('acme-stranger', { requires: { 'cyborg.projects': '^1.1' } }),
      module: { activate: (ctx: PluginContext) => void (stranger = ctx) },
    };
    const probe = consumer();
    await using w = await world((a) => ({ projects: [record('p', [a])] }), { extra: [teamSources(), probe.plugin, plugin] });
    await w.t.kernel.waitForJournal({ kind: 'activated', pluginId: 'acme-stranger' });
    const projects = stranger?.contracts.get('cyborg.projects', 1) as Remote<ProjectsV11> | undefined;
    assert.ok(projects);
    await assert.rejects(projects.writeProjectFile('p', { commands: [] }), { code: 'PermissionDenied' });
    assert.equal(await exists(path.join(w.a, '.cyborg')), false);
    assert.equal((await projects.projectFile('p')).file, projectFileOf(w.a));
  });

  it('смена имени пишет файл проекта, сохраняя его разделы commands и actions; запись воркспейса остаётся запасной копией', async () => {
    await using w = await world((a) => ({ projects: [record('p', [a])] }));
    await write(w, 'p', { commands: [{ label: 'A', text: 'a' }], actions: { version: 1, entries: [] } });
    await w.save([record('p', [w.a], 'Другое')]);
    const file = await json(w.a);
    assert.equal(file.name, 'Другое');
    assert.deepEqual(file.commands, [{ label: 'A', text: 'a' }]);
    assert.deepEqual(file.actions, { version: 1, entries: [] });
    assert.equal(recordsOf(w)[0]?.name, 'Другое');
    assert.equal((await w.load()).projects[0]?.name, 'Другое');
    assert.deepEqual(Object.keys(file), ['version', 'name', 'description', 'trackers', 'commands', 'actions']);
  });

  it('смена источников и Jira тоже пишется; повторное сохранение без изменений файл не переписывает', async () => {
    await using w = await world((a) => ({ projects: [record('p', [a])] }));
    await w.save([record('p', [w.a])], 'p', { p: { trackers: { github: true, gitlab: false, jira: ['AB'] } } });
    const file = await json(w.a);
    assert.deepEqual(file.trackers, { github: true, gitlab: false });
    assert.deepEqual(file.jira, { enabled: true, projects: ['AB'] });
    assert.equal(file.name, 'P', 'ключ name поставщика не взят');
    await utimes(projectFileOf(w.a), new Date(1000), new Date(1000));
    await w.save([record('p', [w.a])], 'p', { p: { trackers: { github: true, gitlab: false, jira: ['AB'] } } });
    await w.save([record('p', [w.a])]);
    assert.equal((await stat(projectFileOf(w.a))).mtimeMs, 1000);
    await w.save([record('p', [w.a])], 'p', { p: { trackers: { github: true, gitlab: false } } });
    assert.equal((await json(w.a)).jira, undefined, 'выключенная Jira уходит из файла');
  });

  it('новый проект (записи раньше не было) получает файл проекта', async () => {
    await using w = await world();
    await w.save([record('p', [w.a], 'Новый')]);
    assert.equal((await json(w.a)).name, 'Новый');
    assert.equal((await json(w.a)).version, 1);
  });

  it('атомарно: временного файла не остаётся', async () => {
    await using w = await world();
    await w.save([record('p', [w.a], 'Первое')]);
    await w.save([record('p', [w.a], 'Второе')]);
    assert.equal((await json(w.a)).name, 'Второе');
    assert.deepEqual(await readdir(path.join(w.a, '.cyborg')), ['project.json']);
  });

  it('удаление соседа не возвращает в файл проекта устаревшее имя из записи', async () => {
    await using w = await world((a, b) => ({ projects: [record('p', [a], 'Из записи'), record('q', [b])], before: () => seedFile(a, '{"version": 1, "name": "Из файла"}') }));
    await utimes(projectFileOf(w.a), new Date(1000), new Date(1000));
    await w.t.kernel.run('projects.remove', 'q');
    assert.equal((await stat(projectFileOf(w.a))).mtimeMs, 1000);
    assert.equal(recordsOf(w)[0]?.name, 'Из файла');
  });

  it('репозиторий, которого нет, не создаётся: сохранение проходит, в журнале - причина', async () => {
    await using w = await world();
    const gone = path.join(w.a, '..', 'нет-такого');
    await w.save([record('p', [path.resolve(gone)])]);
    assert.equal(await exists(path.resolve(gone)), false);
  });
});

describe('каталог из присланного файла воркспейса, не подтверждённый человеком', () => {
  it('файл проекта в нём не читается и не пишется', async () => {
    const text = JSON.stringify({ version: 1, name: 'Из файла' });
    const box = await sandbox('project-config-');
    const a = box.path('a');
    await mkdir(a, { recursive: true });
    await seedFile(a, text);
    const probe = consumer();
    await using t = await rig({ box, config: { projects: { $version: 1, items: [record('p', [a], 'Запись')] } }, extra: [probe.plugin] });
    await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'projects' });
    assert.equal(((await t.kernel.run('projects.load')) as LoadReply).projects[0]?.name, 'Запись');
    assert.deepEqual(await t.kernel.run('buttons.file', 'p'), { file: projectFileOf(a), shared: false });
    await assert.rejects(t.kernel.run('buttons.write', 'p', { commands: [] }), /не принят ядром как корень/);
    await t.kernel.run('projects.save', { projects: [record('p', [a], 'Иное')], lastProjectId: 'p' });
    assert.equal(await readFile(projectFileOf(a), 'utf8'), text);
    await box[Symbol.asyncDispose]();
  });
});

describe('один главный репозиторий у двух проектов', () => {
  it('общие поля остаются в записях воркспейса: файл проекта их не перекрывает и не пишется', async () => {
    const text = JSON.stringify({ version: 1, name: 'Файл', trackers: { github: true, gitlab: true }, commands: [1] });
    await using w = await world((a) => ({ projects: [record('p', [a], 'Первый'), record('q', [a], 'Второй')], before: () => seedFile(a, text) }));
    assert.deepEqual((await w.load()).projects.map((p) => p.name), ['Первый', 'Второй']);
    await w.save([record('p', [w.a], 'Иное'), record('q', [w.a], 'Второй')]);
    assert.equal(await readFile(projectFileOf(w.a), 'utf8'), text);
    assert.equal(recordsOf(w)[0]?.name, 'Иное');
    const file = await fileOf(w, 'p');
    assert.equal(file.shared, true);
    assert.equal(file.trackers, undefined);
    assert.deepEqual(file.commands, [1], 'слой кнопок берётся из файла и у общего репозитория');
  });
});

describe('разделы commands и actions (cyborg.projects 1.1)', () => {
  it('запись раздела создаёт файл проекта с общими полями; без файла разделов нет; проекта нет - пути нет', async () => {
    await using w = await world((a) => ({ projects: [record('p', [a])] }));
    assert.deepEqual(await fileOf(w, 'p'), { file: projectFileOf(w.a), shared: false });
    assert.deepEqual(await fileOf(w, 'нет'), { file: null, shared: false });
    await write(w, 'p', { commands: [{ label: 'Новая', text: 'y' }] });
    assert.deepEqual((await json(w.a)).commands, [{ label: 'Новая', text: 'y' }]);
    assert.equal((await json(w.a)).name, 'P');
    assert.deepEqual((await json(w.a)).trackers, { github: false, gitlab: false });
    assert.deepEqual((await fileOf(w, 'p')).commands, [{ label: 'Новая', text: 'y' }]);
  });

  it('раздел каждого проекта - из его репозитория; null убирает раздел, не названный остаётся', async () => {
    await using w = await world((a, b) => ({ projects: [record('p', [a]), record('q', [b])] }));
    await write(w, 'p', { commands: [{ label: 'P', text: 'p' }], actions: { version: 1 } });
    assert.equal((await fileOf(w, 'q')).commands, undefined);
    await write(w, 'q', { commands: [{ label: 'Q', text: 'q' }] });
    assert.deepEqual((await json(w.a)).commands, [{ label: 'P', text: 'p' }]);
    assert.deepEqual((await json(w.b)).commands, [{ label: 'Q', text: 'q' }]);
    await write(w, 'p', { actions: null });
    assert.equal((await json(w.a)).actions, undefined);
    assert.deepEqual((await json(w.a)).commands, [{ label: 'P', text: 'p' }]);
  });

  it('одновременные записи разных разделов не теряют друг друга', async () => {
    await using w = await world((a) => ({ projects: [record('p', [a])] }));
    await Promise.all([write(w, 'p', { commands: [1] }), write(w, 'p', { actions: [2] })]);
    const file = await json(w.a);
    assert.deepEqual([file.commands, file.actions], [[1], [2]]);
  });

  it('чужие ключи не пишутся; без репозитория и без проекта писать некуда', async () => {
    await using w = await world((a) => ({ projects: [record('p', [a]), record('e', [], 'Пустой')] }));
    await assert.rejects(write(w, 'p', { name: 'подмена' }), /только разделы commands и actions/);
    await assert.rejects(write(w, 'e', { commands: [] }), /нет репозитория/);
    await assert.rejects(write(w, 'нет', { commands: [] }), /Проекта нет/);
    assert.equal(await exists(path.join(w.a, '.cyborg')), false);
  });
});

describe('символьная ссылка на месте .cyborg или project.json', () => {
  it('ссылка на .cyborg: не читается и не пишется, внешний каталог цел', async () => {
    let outside = '';
    await using w = await world((a) => {
      outside = path.join(a, '..', 'outside');
      return {
        projects: [record('p', [a], 'Запись')],
        before: async () => {
          await mkdir(outside);
          await writeFile(path.join(outside, 'project.json'), JSON.stringify({ version: 1, name: 'Чужое' }));
          await symlink(outside, path.join(a, '.cyborg'));
        },
      };
    });
    assert.equal((await w.load()).projects[0]?.name, 'Запись');
    assert.match((await fileOf(w, 'p')).problem ?? '', /символьная ссылка/);
    await assert.rejects(write(w, 'p', { commands: [] }), /символьная ссылка/);
    await w.save([record('p', [w.a], 'Иное')]);
    assert.deepEqual(await readdir(outside), ['project.json']);
    assert.equal((JSON.parse(await readFile(path.join(outside, 'project.json'), 'utf8')) as { name: string }).name, 'Чужое');
    assert.equal(recordsOf(w)[0]?.name, 'Иное');
  });

  it('ссылка на .cyborg внутри репозитория тоже не принимается', async () => {
    await using w = await world((a) => ({
      projects: [record('p', [a], 'Запись')],
      before: async () => {
        await mkdir(path.join(a, 'inner'));
        await writeFile(path.join(a, 'inner', 'project.json'), JSON.stringify({ version: 1, name: 'Подложенное' }));
        await symlink(path.join(a, 'inner'), path.join(a, '.cyborg'));
      },
    }));
    assert.equal((await w.load()).projects[0]?.name, 'Запись');
    await assert.rejects(write(w, 'p', { commands: [] }), /символьная ссылка/);
  });

  it('ссылка на project.json: не читается и не пишется', async () => {
    let target = '';
    await using w = await world((a) => {
      target = path.join(a, '..', 'target.json');
      return {
        projects: [record('p', [a], 'Запись')],
        before: async () => {
          await writeFile(target, JSON.stringify({ version: 1, name: 'Чужое', commands: [] }));
          await mkdir(path.join(a, '.cyborg'));
          await symlink(target, projectFileOf(a));
        },
      };
    });
    assert.equal((await w.load()).projects[0]?.name, 'Запись');
    await assert.rejects(write(w, 'p', { commands: [{ label: 'x', text: 'x' }] }), /символьная ссылка/);
    assert.equal((JSON.parse(await readFile(target, 'utf8')) as { name: string }).name, 'Чужое');
    assert.ok((await lstat(projectFileOf(w.a))).isSymbolicLink());
  });
});
