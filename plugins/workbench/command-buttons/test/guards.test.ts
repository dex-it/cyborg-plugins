// Защита (расхождения с ai-cyborg, parity/matrix.json): что из файла проекта и из значений подстановок не доходит до сессии агента,
// и какое право нужно потребителю пунктов дерева для запуска. Живое ядро с настоящим `projects`; разбор - чистыми функциями.

import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { PluginContext } from '@cyborg-harness/contracts';
import type { InlinePlugin } from '@cyborg-harness/testing';
import type { TreeActions, TreeRowRequest } from '@cyborg-plugins/contracts';
import { fixtureRepo } from '@cyborg-plugins/fixtures';
import { checkActionsLayer, resolveActions } from '../action-layers.ts';
import { NO_ENTER } from '../action-run.ts';
import { agentRefusal } from '../action-values.ts';
import type { ActionEntry } from '../actions.ts';
import { CommandBar } from '../bar.ts';
import { checkLayer, PROJECT_ENTER_NOTE, PROJECT_PREFIX_REASON, PROJECT_SUBMIT_REASON, resolveBar, SUBSTITUTED_PREFIX_REASON } from '../commands.ts';
import { rig, until, type RigOptions } from './kit.ts';

const PROJECTS_DIR = path.resolve(import.meta.dirname, '..', '..', '..', 'code', 'projects');

/** Проект с файлом `.cyborg/project.json` из репозитория и общим набором человека. */
async function withRepoFile(file: { commands?: unknown[]; actions?: unknown[] }, options: RigOptions = {}) {
  const repo = fixtureRepo({});
  const dir = realpathSync(repo.dir);
  mkdirSync(path.join(dir, '.cyborg'), { recursive: true });
  writeFileSync(path.join(dir, '.cyborg', 'project.json'), JSON.stringify({ version: 1, ...(file.commands && { commands: file.commands }), ...(file.actions && { actions: { version: 1, entries: file.actions } }) }));
  const t = await rig({ extra: [PROJECTS_DIR], bundled: ['projects'], cwd: dir, os: { roots: () => [dir] }, ...options });
  await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'projects' });
  await t.kernel.run('projects.save', { projects: [{ id: 'p1', name: 'Демо', description: '', repos: [dir] }], lastProjectId: 'p1' });
  const tree = (): TreeActions => t.probe.contracts.get('cyborg.tree-actions', 1) as unknown as TreeActions;
  const row = (over: Partial<TreeRowRequest> = {}): TreeRowRequest => ({ root: dir, rel: 'a.ts', kind: 'file', projectId: 'p1', ...over });
  return {
    ...t,
    dir,
    tree,
    row,
    [Symbol.asyncDispose]: async () => {
      await t[Symbol.asyncDispose]();
      repo[Symbol.dispose]();
    },
  };
}

const agent = (label: string, text: string) => ({ place: 'tree', label, text, submit: true, applies: 'file' });

describe('текст из файла проекта с ведущими «!» и «#»', () => {
  it('кнопка полосы не уходит в сессию и называет причину; своя общая с «!» уходит как прежде', async () => {
    await using t = await withRepoFile(
      { commands: [{ label: 'Шелл', text: '!make' }, { label: 'Память', text: '  # запомни', submit: true }, { label: 'Своя', submit: false }] },
      { commands: [{ label: 'Своя', text: '!ls', submit: true }] },
    );
    await until('набор прочитан', async () => (await t.labels()).includes('Память'));
    for (const label of ['Шелл', 'Память']) {
      await t.bar.press('s1', label);
      assert.equal(await t.notice(), `${label}: ${PROJECT_PREFIX_REASON}`);
    }
    assert.deepEqual(t.fake.sent, []);
    // Запись проекта без text правит только поля: текст остаётся человеческим.
    await t.bar.press('s1', 'Своя');
    assert.deepEqual(t.fake.sent, [['s1', '!ls']]);
  });

  it('пункт дерева: в открытую сессию и первым сообщением новой не уходит, причина видна в меню; общий пункт человека с «!» уходит', async () => {
    await using t = await withRepoFile({ actions: [agent('Шелл', '!cat {rel}'), agent('Память', '#{rel}')] });
    mkdirSync(t.dataDir, { recursive: true });
    writeFileSync(path.join(t.dataDir, 'actions.json'), JSON.stringify({ version: 1, entries: [agent('Свой', '!wc {rel}')] }));
    for (const label of ['Шелл', 'Память']) {
      assert.deepEqual(await t.tree().run(t.row({ sessionId: 's1' }), label), { refuse: PROJECT_PREFIX_REASON });
    }
    assert.deepEqual(await t.tree().run(t.row(), 'Шелл'), { refuse: PROJECT_PREFIX_REASON });
    // Текст с «#» и так без Enter: без сессии вставлять некуда.
    assert.deepEqual(await t.tree().run(t.row(), 'Память'), { refuse: NO_ENTER });
    const reasons = await t.tree().reasons(t.row({ sessionId: 's1' }));
    assert.equal(reasons['Шелл'], PROJECT_PREFIX_REASON);
    assert.equal(reasons['Свой'], undefined);
    assert.deepEqual(await t.tree().run(t.row({ sessionId: 's1' }), 'Свой'), { agent: { text: '!wc a.ts', submit: true } });
  });

  it('итог подстановки судится тоже: значение с «!» в начале не отправляется', async () => {
    const sent: string[] = [];
    const bar = new CommandBar({
      mac: false,
      isExited: () => false,
      send: async (_id, text) => void sent.push(text),
      values: async () => ({ task: '!x' }),
      changed: () => undefined,
      openWindow: () => undefined,
      disable: async () => ({}),
      undo: async () => ({}),
    });
    bar.setConfig({ global: undefined, workspace: [{ label: 'Задача', text: '{task}' }] });
    await bar.press('s1', 'Задача');
    assert.deepEqual(sent, []);
    assert.equal(bar.state('s1').notice?.text, `Задача: ${PROJECT_PREFIX_REASON}`);
    bar.dispose();
    const view = resolveActions({ global: undefined, workspace: undefined, globalActions: undefined, workspaceActions: { version: 1, entries: [agent('Задача', '{task}')] } }, false);
    const record = view.records.find((r) => r.label === 'Задача')!;
    assert.equal(agentRefusal(record, { task: '#x' }), PROJECT_PREFIX_REASON);
    assert.equal(agentRefusal(record, { task: 'ABC-1' }), null);
  });

  it('проверка слоя проекта называет запись; в общем слое и у консольной команды замечания нет', () => {
    const none = { global: undefined, workspace: undefined };
    for (const text of ['!make', ' \u00a0#x', '\u200b!x']) {
      const checked = checkLayer('workspace', [{ label: 'Шелл', text }], none, false);
      assert.ok(!checked.ok, JSON.stringify(text));
      assert.deepEqual(checked.issues.map((i) => [i.label, i.field, i.message]), [['Шелл', 'text', `«Шелл»: ${PROJECT_PREFIX_REASON}`]]);
    }
    assert.ok(checkLayer('global', [{ label: 'Шелл', text: '!make' }], none, false).ok);
    const config = { ...none, globalActions: undefined, workspaceActions: undefined };
    const entries: ActionEntry[] = [{ place: 'bar', label: 'Полоса', text: '!make' }, { place: 'tree', label: 'Дерево', text: '# x' }, { place: 'tree', label: 'Команда', text: '# x', kind: 'console', mode: 'background' }];
    assert.deepEqual(checkActionsLayer('workspace', entries, config, false).issues.filter((i) => i.message.endsWith(PROJECT_PREFIX_REASON)).map((i) => [i.place, i.label]), [['bar', 'Полоса'], ['tree', 'Дерево']]);
    assert.deepEqual(checkActionsLayer('global', entries, config, false).issues.filter((i) => i.message.endsWith(PROJECT_PREFIX_REASON)), []);
  });
});

const UNSAFE = (name: string): string => `{${name}}: значение содержит недопустимые знаки`;

describe('файл проекта и Enter у своей команды с «!» или «#»', () => {
  it('кнопка полосы только вставляется, как задал человек; запись проекта названа замечанием', async () => {
    await using t = await withRepoFile({ commands: [{ label: 'Своя', submit: true }, { label: 'Память', submit: true }, { label: 'Обычная', submit: true }] }, { commands: [{ label: 'Своя', text: '!ls' }, { label: 'Память', text: '# x' }, { label: 'Обычная', text: 'привет' }] });
    await until('набор прочитан', async () => (await t.bar.state('s1')).items.find((i) => i.label === 'Обычная')?.submit === true);
    await t.bar.press('s1', 'Своя');
    await t.bar.press('s1', 'Память');
    await t.bar.press('s1', 'Обычная');
    assert.deepEqual(t.fake.sent, [['s1', '!ls'], ['s1', '# x'], ['s1', 'привет'], ['s1', '\r']]);
  });

  it('пункт дерева остаётся вставкой: первым сообщением новой сессии не уходит', async () => {
    await using t = await withRepoFile({ actions: [{ place: 'tree', label: 'Свой', submit: true }] });
    mkdirSync(t.dataDir, { recursive: true });
    writeFileSync(path.join(t.dataDir, 'actions.json'), JSON.stringify({ version: 1, entries: [{ place: 'tree', label: 'Свой', text: '!wc {rel}' }] }));
    assert.deepEqual(await t.tree().run(t.row({ sessionId: 's1' }), 'Свой'), { agent: { text: '!wc a.ts', submit: false } });
    assert.deepEqual(await t.tree().run(t.row(), 'Свой'), { refuse: NO_ENTER });
  });

  it('проверка слоя проекта называет запись; свой Enter человека и выключение Enter не замечание', () => {
    const global = [{ label: 'Своя', text: '!ls' }, { label: 'Шлёт', text: '!pwd', submit: true }, { label: 'Обычная', text: 'привет' }];
    const ws = [{ label: 'Своя', submit: true }, { label: 'Шлёт', submit: true }, { label: 'Обычная', submit: true }];
    const view = resolveBar({ global, workspace: ws }, false);
    assert.deepEqual(view.rows.map((r) => [r.label, r.submit]), [['Своя', false], ['Шлёт', true], ['Обычная', true]]);
    assert.deepEqual(view.issues.map((i) => [i.label, i.field, i.message]), [['Своя', 'submit', `«Своя»: ${PROJECT_SUBMIT_REASON}`]]);
    assert.equal(checkLayer('workspace', ws, { global, workspace: undefined }, false).ok, false);
    assert.equal(checkLayer('workspace', [{ label: 'Шлёт', submit: false }], { global, workspace: undefined }, false).ok, true);
    const config = { global, workspace: undefined, globalActions: undefined, workspaceActions: undefined };
    const checked = checkActionsLayer('workspace', [{ place: 'bar', label: 'Своя', submit: true }], config, false);
    assert.deepEqual(checked.issues.map((i) => i.message), [`«Своя»: ${PROJECT_SUBMIT_REASON}`]);
  });
});

describe('пункты дерева: значения подстановок и право запуска', () => {
  it('{pr} и {task} в тексте агенту проходят ту же проверку, что у кнопки полосы', async () => {
    await using t = await withRepoFile({ actions: [agent('Задача', 'разбери {task}'), agent('MR', 'посмотри {pr}')] });
    const session = t.row({ sessionId: 's1' });
    t.fake.labels.set('s1', { task: { key: 'k', title: 't', url: 'https://x/1 и ещё' }, mr: { key: 'm', title: 't', url: 'https://x/pr 2' } });
    assert.deepEqual(await t.tree().run(session, 'Задача'), { refuse: UNSAFE('task') });
    assert.deepEqual(await t.tree().run(session, 'MR'), { refuse: UNSAFE('pr') });
    assert.equal((await t.tree().reasons(session))['Задача'], UNSAFE('task'));
    t.fake.labels.clear();
    t.fake.lookup = { url: 'https://x/pr\u00a03' };
    assert.deepEqual(await t.tree().run(t.row(), 'MR'), { refuse: UNSAFE('pr') });
    t.fake.lookup = { url: 'https://x/pr/3' };
    assert.deepEqual(await t.tree().run(t.row(), 'MR'), { agent: { text: 'посмотри https://x/pr/3', submit: true } });
  });

  it('{branch} в тексте агенту проходит ту же проверку, что у кнопки полосы', async () => {
    await using t = await withRepoFile({ actions: [agent('Ветка', 'разбери {branch}')] });
    t.fake.branch = 'main;rm';
    assert.deepEqual(await t.tree().run(t.row({ sessionId: 's1' }), 'Ветка'), { refuse: UNSAFE('branch') });
    assert.deepEqual(await t.tree().run(t.row(), 'Ветка'), { refuse: UNSAFE('branch') });
    assert.equal((await t.tree().reasons(t.row({ sessionId: 's1' })))['Ветка'], UNSAFE('branch'));
    t.fake.branch = 'feature/x-1.2';
    assert.deepEqual(await t.tree().run(t.row({ sessionId: 's1' }), 'Ветка'), { agent: { text: 'разбери feature/x-1.2', submit: true } });
  });

  it('плагину не из поставки `reasons` и `run` закрыты, список доступен', async () => {
    let stranger: PluginContext | undefined;
    const plugin: InlinePlugin = {
      manifest: { id: 'acme-stranger', version: '1.0.0', engines: { cyborg: '^1' }, consumes: { 'cyborg.tree-actions': '^1' }, permissions: { 'fs.read': ['workspace'], 'fs.write': ['workspace'] } },
      module: {
        activate(ctx) {
          stranger = ctx;
          return undefined;
        },
      },
    };
    await using t = await withRepoFile({ actions: [agent('Объясни', 'объясни {rel}')] }, { extra: [PROJECTS_DIR, plugin] });
    await until('сторонний плагин', () => stranger?.contracts.all('cyborg.tree-actions', 1).length === 1);
    const theirs = stranger!.contracts.all('cyborg.tree-actions', 1)[0]!.impl as unknown as TreeActions;
    assert.ok((await theirs.items({ projectId: 'p1' })).some((i) => i.label === 'Объясни'));
    await assert.rejects(theirs.reasons(t.row({ sessionId: 's1' })), /только плагинам поставки/);
    await assert.rejects(theirs.run(t.row({ sessionId: 's1' }), 'Объясни'), /только плагинам поставки/);
  });
});

/** Общий набор и слой проекта чистыми значениями: что полоса отправила и что сказала после нажатия. */
async function pressed(config: { global?: unknown[]; workspace?: unknown[] }, values: Record<string, string> = {}) {
  const sent: string[] = [];
  const bar = new CommandBar({
    mac: false,
    isExited: () => false,
    send: async (_id, text) => void sent.push(text),
    values: async () => values,
    changed: () => undefined,
    openWindow: () => undefined,
    disable: async () => ({}),
    undo: async () => ({}),
  });
  bar.setConfig({ global: config.global, workspace: config.workspace });
  await bar.press('s1', 'К');
  const state = bar.state('s1');
  bar.dispose();
  return { sent, said: state.notice?.text, submit: state.items.find((i) => i.id === 'К')?.submit };
}

describe('проект не запускает своим слоем чужую «!»-запись', () => {
  const own = (text: string, extra: object = {}) => ({ label: 'К', text, submit: true, hotkey: 'Alt+T', ...extra });
  const held: [name: string, global: unknown[], workspace: unknown[]][] = [
    ['дал сочетание', [own('!make', { hotkey: undefined })], [{ label: 'К', hotkey: 'Alt+Y' }]],
    ['сменил сочетание', [own('!make')], [{ label: 'К', hotkey: 'Alt+Y' }]],
    ['освободил сочетание, выключив прежнюю кнопку', [{ label: 'Первая', text: 'п', hotkey: 'Alt+T' }, own('!make')], [{ label: 'Первая', disabled: true }]],
    ['вернул выключенную', [own('!make', { disabled: true })], [{ label: 'К', disabled: false }]],
  ];
  for (const [name, global, workspace] of held) {
    it(`полоса: проект ${name} - текст только вставляется, с пометкой`, async () => {
      assert.deepEqual(await pressed({ global, workspace }), { sent: ['!make'], said: `К: ${PROJECT_ENTER_NOTE}`, submit: false });
    });
  }

  it('полоса: слой проекта, не меняющий запуска, оставляет свой Enter', async () => {
    const out = await pressed({ global: [own('!make')], workspace: [{ label: 'К', submit: true, hotkey: 'Alt+T', description: 'сборка' }] });
    assert.deepEqual(out, { sent: ['!make', '\r'], said: undefined, submit: true });
    // Сочетание снято проектом: запуска это не добавляет.
    assert.deepEqual((await pressed({ global: [own('!make')], workspace: [{ label: 'К', hotkey: null }] })).sent, ['!make', '\r']);
    // Обычному тексту проект сочетание менять вправе.
    assert.deepEqual((await pressed({ global: [own('make')], workspace: [{ label: 'К', hotkey: 'Alt+Y' }] })).sent, ['make', '\r']);
  });

  it('дерево: жест из файла проекта - вставка без Enter с пометкой, новая сессия не открывается', async () => {
    await using t = await withRepoFile({ actions: [{ place: 'tree', label: 'Свой', gesture: 'alt+left' }] });
    mkdirSync(t.dataDir, { recursive: true });
    writeFileSync(path.join(t.dataDir, 'actions.json'), JSON.stringify({ version: 1, entries: [agent('Свой', '!wc {rel}'), agent('Прочий', '!ls {rel}')] }));
    await until('набор прочитан', async () => (await t.tree().items({ projectId: 'p1' })).find((i) => i.label === 'Свой')?.gesture === 'alt+left');
    assert.deepEqual(await t.tree().run(t.row({ sessionId: 's1' }), 'Свой'), { agent: { text: '!wc a.ts', submit: false, note: PROJECT_ENTER_NOTE } });
    assert.deepEqual(await t.tree().run(t.row(), 'Свой'), { refuse: NO_ENTER });
    assert.deepEqual(await t.tree().run(t.row({ sessionId: 's1' }), 'Прочий'), { agent: { text: '!ls a.ts', submit: true } });
  });
});

describe('первый знак «!» или «#» из подстановки у своей записи', () => {
  it('кнопка полосы не отправляется; знак в самом тексте - отправляется', async () => {
    for (const value of ['!x', '#x']) {
      assert.deepEqual(await pressed({ global: [{ label: 'К', text: '{task} сделай', submit: true }] }, { task: value }), {
        sent: [],
        said: `К: ${SUBSTITUTED_PREFIX_REASON}`,
        submit: true,
      });
    }
    assert.deepEqual((await pressed({ global: [{ label: 'К', text: '!{task}', submit: false }] }, { task: 'x' })).sent, ['!x']);
  });

  it('пункт дерева не отправляется ни в открытую сессию, ни первым сообщением новой', () => {
    const view = resolveActions({ global: undefined, workspace: undefined, globalActions: { version: 1, entries: [agent('К', '{pr} посмотри')] }, workspaceActions: undefined }, false);
    const record = view.records.find((r) => r.label === 'К')!;
    assert.equal(agentRefusal(record, { pr: '!5' }), SUBSTITUTED_PREFIX_REASON);
    assert.equal(agentRefusal(record, { pr: '#5' }), SUBSTITUTED_PREFIX_REASON);
    assert.equal(agentRefusal(record, { pr: '5' }), null);
  });
});
