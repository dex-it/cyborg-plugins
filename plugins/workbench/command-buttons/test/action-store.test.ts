// Перенос test/action-store.test.ts ai-cyborg (0406ec7). Общий слой здесь - `commands.json` и `actions.json` каталога данных плагина, слой проекта - разделы
// `commands` и `actions` файла проекта. Проверки прежних файлов (`<воркспейс>.actions.json`, разделы config.json) не переносятся: данные ai-cyborg не переносятся (решение 7 в #6).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { resolveActions, splitLayer } from '../action-layers.ts';
import { ActionStore } from '../action-store.ts';
import type { ActionEntry } from '../actions.ts';
import { layerRig } from './layer-rig.ts';

const dirs: string[] = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function rig() {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-action-store-'));
  dirs.push(userData);
  return { userData, ...layerRig(userData) };
}
const snapshot = async (store: ActionStore, layer: 'global' | 'workspace') => (await store.load()).snapshots[layer];

const WORKSPACE: ActionEntry[] = [
  { place: 'bar', label: 'Сборка', text: 'собери проект', submit: true },
  { place: 'bar', label: 'Тесты', kind: 'console', mode: 'background', text: 'npm test' },
  { place: 'tree', label: 'Тест файла', kind: 'console', mode: 'terminal', text: 'npx tsx --test {path}', applies: 'file', mask: '*.test.ts', gesture: 'alt+left' },
  { place: 'tree', label: 'Объясни', text: 'объясни {rel}', submit: true },
];

const records = async (store: ActionStore) =>
  resolveActions((await store.load()).config, false).records.filter((r) => r.from !== 'builtin').map((r) => `${r.place}:${r.label}:${r.kind}:${r.text}:${r.mode ?? ''}:${r.gesture ?? ''}:${r.mask ?? ''}`);

const NEW_RECORDS = ['bar:Сборка:agent:собери проект:::', 'bar:Тесты:console:npm test:background::', 'tree:Тест файла:console:npx tsx --test {path}:terminal:alt+left:*.test.ts', 'tree:Объясни:agent:объясни {rel}:::'];

const CHANGED = 'Кнопки изменились на диске после открытия окна';

describe('хранилище слоёв действий: разделы файлов', () => {
  it('load отдаёт кнопки и действия каждого слоя; без действий поля пустые и без замечаний', async () => {
    const { store, commands, project } = rig();
    await commands.saveCommands([{ label: 'Общая', text: 'общая' }]);
    await project.save('p', [{ label: 'Своя', text: 'своя' }]);
    assert.deepEqual((await store.load()).config, { global: [{ label: 'Общая', text: 'общая' }], workspace: [{ label: 'Своя', text: 'своя' }], globalActions: undefined, workspaceActions: undefined });
  });

  it('раздел действий без записей не создаётся; существующий и ставший пустым пишется { version: 1, entries: [] }', async () => {
    const { store, projectJson } = rig();
    await store.saveLayer('workspace', splitLayer(WORKSPACE.slice(0, 1), []));
    assert.equal('actions' in JSON.parse(fs.readFileSync(projectJson, 'utf8')), false);
    await store.saveLayer('workspace', splitLayer(WORKSPACE, []));
    assert.ok(JSON.parse(fs.readFileSync(projectJson, 'utf8')).actions.entries.length);
    await store.saveLayer('workspace', splitLayer(WORKSPACE.slice(0, 1), []));
    assert.deepEqual(JSON.parse(fs.readFileSync(projectJson, 'utf8')).actions, { version: 1, entries: [] });
  });

  for (const layer of ['global', 'workspace'] as const) {
    it(`слой ${layer}: записи дерева и консольные - в разделе действий, записи полосы вида agent - в кнопках; в кнопках нет полей действий (ST-22008 AC-5)`, async () => {
      const r = rig();
      await r.store.saveLayer(layer, splitLayer(WORKSPACE, []));
      assert.deepEqual((await records(r.store)).sort(), [...NEW_RECORDS].sort());
      const commands = (layer === 'global' ? JSON.parse(fs.readFileSync(r.commands.file, 'utf8')) : JSON.parse(fs.readFileSync(r.projectJson, 'utf8')).commands) as Record<string, unknown>[];
      assert.deepEqual(commands.map((c) => c.label), ['Сборка']);
      for (const c of commands) for (const field of ['kind', 'mode', 'place', 'applies', 'mask', 'gesture', 'after']) assert.equal(field in c, false, field);
      assert.deepEqual(r.readOwn(layer).map((e) => e.label).sort(), ['Объясни', 'Тест файла', 'Тесты']);
    });
  }
});

describe('запись слоя и сверка с диском', () => {
  it('сбой записи общих кнопок возвращает прежний файл действий: слой не остаётся наполовину новым', async () => {
    const r = rig();
    await r.store.saveLayer('global', splitLayer(WORKSPACE, []));
    const before = fs.readFileSync(r.actions.file, 'utf8');
    const store = new ActionStore({ commands: { read: () => r.commands.read(), saveCommands: async () => { throw new Error('диск полон'); } }, actions: r.actions, project: r.project });
    await assert.rejects(store.saveLayer('global', splitLayer(WORKSPACE.slice(2), [])), /диск полон/);
    assert.deepEqual(JSON.parse(fs.readFileSync(r.actions.file, 'utf8')), JSON.parse(before));
  });

  it('снимок слоя: изменился на диске любой из двух разделов - «Кнопки изменились на диске после открытия окна», ничего не записано', async () => {
    const { store, projectJson, project } = rig();
    await store.saveLayer('workspace', splitLayer(WORKSPACE, []));
    const snap = await snapshot(store, 'workspace');
    const file = JSON.parse(fs.readFileSync(projectJson, 'utf8'));
    fs.writeFileSync(projectJson, JSON.stringify({ ...file, actions: { version: 1, entries: [] } }));
    await assert.rejects(store.saveLayer('workspace', splitLayer(WORKSPACE.slice(0, 1), []), snap), { message: CHANGED });
    fs.writeFileSync(projectJson, JSON.stringify(file));
    const snap2 = await snapshot(store, 'workspace');
    await project.save('p', [{ label: 'Другая', text: 'другая' }]);
    await assert.rejects(store.saveLayer('workspace', splitLayer(WORKSPACE.slice(0, 1), []), snap2), { message: CHANGED });
    await store.saveLayer('workspace', splitLayer(WORKSPACE.slice(0, 1), []), await snapshot(store, 'workspace'));
  });

  it('снимок общего слоя - канонический JSON разделов, не текст файлов', async () => {
    const { store, actions } = rig();
    await store.saveLayer('global', splitLayer(WORKSPACE, []));
    const snap = await snapshot(store, 'global');
    fs.writeFileSync(actions.file, JSON.stringify(JSON.parse(fs.readFileSync(actions.file, 'utf8')), null, 4));
    await store.saveLayer('global', splitLayer(WORKSPACE, []), snap);
  });

  it('испорченный файл действий: замечание, «Сохранить» отказывает и файл не трогает; версия не 1 - замечание', async () => {
    const { store, actions } = rig();
    fs.writeFileSync(actions.file, '{ not json');
    const { config } = await store.load();
    assert.match(config.globalActionsProblem ?? '', /не разобран/);
    await assert.rejects(store.saveLayer('global', splitLayer(WORKSPACE, [])), /не разобран.*кнопки записаны не были/);
    assert.equal(fs.readFileSync(actions.file, 'utf8'), '{ not json');
    assert.ok(resolveActions(config, false).problems.some((p) => p.includes('не разобран')));
    fs.writeFileSync(actions.file, JSON.stringify({ version: 2, entries: [] }));
    assert.match((await store.load()).config.globalActionsProblem ?? '', /версия 2 не поддерживается/);
    await assert.rejects(store.saveLayer('global', splitLayer(WORKSPACE, [])), /версия 2/);
  });

  it('проектов нет: слоя проекта нет, запись в него - отказ', async () => {
    const r = rig();
    const store = new ActionStore({ commands: r.commands, actions: r.actions, project: { read: async () => null, save: async () => undefined } });
    const { config } = await store.load();
    assert.equal(config.workspace, undefined);
    assert.equal(config.workspaceActions, undefined);
    await assert.rejects(store.saveLayer('workspace', splitLayer(WORKSPACE, [])), /Проект не выбран/);
  });
});
