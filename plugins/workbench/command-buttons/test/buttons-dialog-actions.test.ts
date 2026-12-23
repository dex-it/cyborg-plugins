// Перенос test/buttons-dialog-actions.test.ts ai-cyborg (0406ec7): логика окна «Кнопки» поверх писателя слоёв плагина.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { ActionApprovals } from '../action-approvals.ts';
import { resolveActions } from '../action-layers.ts';
import type { FileLayer } from '../commands.ts';
import { ButtonsService } from '../service.ts';
import { layerRig } from './layer-rig.ts';
import { nodeFs } from './node-fs.ts';
import { actionCtx, addAction, approvalTexts, buttonsView, GROUP_TITLES, keptTexts, setActionFields, type ButtonRow, type ButtonsState } from '../buttons.ts';
import {
  actionFormFields,
  actionMarks,
  APPROVALS_NOT_SAVED,
  approveCountText,
  BUILTIN_MARK,
  chipNames,
  gestureChoices,
  kindPatch,
  moveActionRow,
  NOT_APPROVED_MARK,
  NOT_APPROVED_REPO_MARK,
  NOT_APPROVED_SAVED_MARK,
  saveOutcome,
  saveRequest,
  unapprovedToSave,
  writeActionEntries,
} from '../ui/dialog.ts';

const dirs: string[] = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

async function rig(opts: { approvalsFile?: (userData: string) => string } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-buttons-dialog-'));
  dirs.push(userData);
  const { commands, project, store, writeOwn } = layerRig(userData);
  const approvals = new ActionApprovals(nodeFs, opts.approvalsFile?.(userData) ?? path.join(userData, 'action-approvals.json'));
  let prompts: unknown;
  const service = new ButtonsService({
    commands,
    prompts: { read: async () => ({ raw: prompts }), savePrompts: async (p) => void (prompts = p) },
    project,
    mac: false,
    announce: () => undefined,
    actions: store,
    approvals,
  });
  /** Окно открыто: состояние и снимок с диска тем же чтением, признак одобрения одним запросом. */
  const open = async (layer: FileLayer = 'workspace') => {
    const { config: cfg, snapshots } = await store.load();
    const state: ButtonsState = { commands: { global: cfg.global, workspace: cfg.workspace }, prompts, hasWorkspace: true, mac: false, actions: { global: cfg.globalActions, workspace: cfg.workspaceActions } };
    const rows = buttonsView(state, layer).groups.flatMap((g) => g.rows);
    const texts = rows.filter((r) => r.action?.kind === 'console').map((r) => r.text);
    const approved = new Map(await Promise.all(texts.map(async (t) => [t, await approvals.has(t)] as const)));
    const base = { commands: layer === 'global' ? cfg.global : cfg.workspace, actions: snapshots[layer] };
    return { state, approved, base, rows, view: buttonsView(state, layer) };
  };
  const record = async (place: string, label: string) => resolveActions((await store.load()).config, false).records.find((r) => r.place === place && r.label === label);
  return { userData, store, approvals, service, writeOwn, open, record };
}

const rowOf = (rows: ButtonRow[], place: string, label: string): ButtonRow => {
  const row = rows.find((r) => r.place === place && r.label === label);
  assert.ok(row, `нет строки ${place}:${label}`);
  return row;
};

const LINT = { place: 'tree', label: 'Линт', kind: 'console', mode: 'terminal', text: 'eslint {path}', applies: 'file' } as const;

describe('окно «Кнопки»: одобрение консольных команд', () => {
  it('ST-22006 AC-9, защита: команда от сессии в общем слое без изменения не одобряется; изменённая в окне названа числом и после «Сохранить» одобрена', async () => {
    const r = await rig();
    assert.match(await r.service.add('s1', { ...LINT, layer: 'all' }), /не одобрена/);
    const before = await r.open('global');
    const row = rowOf(before.rows, 'tree', 'Линт');
    const disk = new Set(approvalTexts(before.state, 'global'));
    assert.ok(actionMarks(row, before.approved, false, new Set(), disk).includes(NOT_APPROVED_SAVED_MARK));
    assert.deepEqual(unapprovedToSave(before.state, 'global', before.approved, disk), []);
    assert.deepEqual(await r.service.save(saveRequest(before.state, 'global', before.base)), {});
    assert.equal(await r.approvals.has('eslint {path}'), false);
    const opened = await r.open('global');
    const edited = setActionFields(actionCtx(opened.state, 'global'), 'tree', 'Линт', { text: 'eslint --fix {path}', kind: 'console', mode: 'terminal' });
    assert.ok(edited.ok);
    const files = writeActionEntries(opened.state, 'global', edited.entries);
    assert.ok(!('error' in files));
    const state = { ...opened.state, actions: { global: files.actions, workspace: opened.state.actions?.workspace } };
    assert.ok(actionMarks(rowOf(buttonsView(state, 'global').groups.flatMap((g) => g.rows), 'tree', 'Линт'), opened.approved, false, new Set(), disk).includes(NOT_APPROVED_MARK));
    assert.deepEqual(unapprovedToSave(state, 'global', opened.approved, disk), ['eslint --fix {path}']);
    assert.equal(approveCountText(1), 'Сохранение одобрит неодобренных команд: 1');
    const reply = await r.service.save(saveRequest(state, 'global', opened.base));
    assert.deepEqual(reply, {});
    assert.equal(saveOutcome(reply).close, true);
    const afterSave = await r.open('global');
    assert.equal(await r.approvals.has('eslint --fix {path}'), true);
    assert.equal(actionMarks(rowOf(afterSave.rows, 'tree', 'Линт'), afterSave.approved, false).includes(NOT_APPROVED_MARK), false);
    assert.equal(unapprovedToSave(afterSave.state, 'global', afterSave.approved).length, 0);
    assert.equal(approveCountText(0), '');
  });

  it('FR-22017: команда слоя проекта с диска (из репозитория) помечена «из файла проекта», в число одобряемых не входит, сохранение её не одобряет', async () => {
    const r = await rig();
    await r.service.add('s1', { ...LINT });
    const o = await r.open();
    const repo = new Set(['eslint {path}']);
    assert.ok(actionMarks(rowOf(o.rows, 'tree', 'Линт'), o.approved, false, repo).includes(NOT_APPROVED_REPO_MARK));
    assert.deepEqual(unapprovedToSave(o.state, 'workspace', o.approved, repo), []);
    assert.deepEqual(await r.service.save(saveRequest(o.state, 'workspace', o.base)), {});
    assert.equal(await r.approvals.has('eslint {path}'), false);
  });

  it('ST-22006 AC-15: черновик, закрытый без сохранения, ничего не одобряет; новая запись черновика не попадает в набор', async () => {
    const r = await rig();
    const opened = await r.open();
    assert.deepEqual(await r.service.save({ scope: 'workspace', commands: [], actions: [LINT], base: opened.base }), {});
    assert.equal(await r.approvals.has('eslint {path}'), true);
    // Черновик: текст A правлен на B, заведена новая запись C; окно закрыто без «Сохранить».
    const draft = await r.open();
    const edited = setActionFields(actionCtx(draft.state, 'workspace'), 'tree', 'Линт', { text: 'eslint --fix {path}', kind: 'console', mode: 'terminal' });
    assert.ok(edited.ok);
    const files = writeActionEntries(draft.state, 'workspace', [...edited.entries, { place: 'tree', label: 'Сборка', kind: 'console', mode: 'background', text: 'make {name}' }]);
    assert.ok(!('error' in files));
    assert.equal((await r.record('tree', 'Линт'))?.text, 'eslint {path}');
    assert.equal(await r.approvals.has('eslint --fix {path}'), false);
    assert.equal(await r.record('tree', 'Сборка'), undefined);
    // Сессия записывает B и C инструментами: обе не одобрены, запуск спросит согласия.
    await r.service.update('s1', { place: 'tree', label: 'Линт', kind: 'console', mode: 'terminal', text: 'eslint --fix {path}' });
    await r.service.add('s1', { place: 'tree', label: 'Сборка', kind: 'console', mode: 'background', text: 'make {name}' });
    assert.equal((await r.record('tree', 'Линт'))?.text, 'eslint --fix {path}');
    assert.equal(await r.approvals.has('eslint --fix {path}'), false);
    assert.equal(await r.approvals.has('make {name}'), false);
    // Одобряет только канал сохранения: окно спрашивает признак, но само ничего не одобряет.
    const source = fs.readFileSync(new URL('../ui/dialog.ts', import.meta.url), 'utf8');
    assert.deepEqual([...source.matchAll(/api\.(\w*[Aa]pprov\w*)/g)].map((m) => m[1]), ['actionsApproved', 'actionsApproved']);
  });

  it('защита, цель п.7.24: число неодобренных перед «Сохранить» считает новые команды слоя, в том числе выключенные, но не частичные над общими («из: общая») и не лежавшие в файле', async () => {
    const r = await rig();
    r.writeOwn('global', [LINT, { place: 'bar', label: 'Сборка', kind: 'console', mode: 'background', text: 'npm run build' }, { place: 'bar', label: 'Деплой', kind: 'console', mode: 'terminal', text: 'make deploy' }]);
    r.writeOwn('workspace', [
      { place: 'tree', label: 'Линт', gesture: 'alt+left' },
      { place: 'bar', label: 'Сборка', disabled: true },
      { place: 'tree', label: 'Тесты', kind: 'console', mode: 'background', text: 'npm test', disabled: true },
    ]);
    const o = await r.open();
    assert.equal(rowOf(o.rows, 'tree', 'Линт').from.text, 'global');
    const kept = keptTexts(o.state, 'workspace');
    assert.deepEqual(unapprovedToSave(o.state, 'workspace', o.approved, kept), []);
    const added = addAction(actionCtx(o.state, 'workspace'), { place: 'tree', label: 'Новая', kind: 'console', mode: 'background', text: 'make new', disabled: true });
    assert.ok(added.ok);
    // И новая частичная запись над общей командой: выключение заводит её в черновике.
    const files = writeActionEntries(o.state, 'workspace', [...added.entries, { place: 'bar', label: 'Деплой', disabled: true }]);
    assert.ok(!('error' in files));
    const state = { ...o.state, commands: { ...o.state.commands, workspace: files.commands }, actions: { global: o.state.actions?.global, workspace: files.actions } };
    assert.ok(approvalTexts(state, 'workspace').includes('make deploy'));
    assert.deepEqual(unapprovedToSave(state, 'workspace', o.approved, kept), ['make new']);
    assert.equal(unapprovedToSave(state, 'workspace', new Map([['make new', true]]), kept).length, 0);
    assert.deepEqual(await r.service.save(saveRequest(state, 'workspace', o.base)), {});
    assert.equal(await r.approvals.has('make new'), true);
    for (const text of ['eslint {path}', 'npm run build', 'npm test', 'make deploy']) assert.equal(await r.approvals.has(text), false, text);
  });

  it('цель п.7.15: «Сохранить» прошло, а одобрение не записалось - сообщение в окне, окно не закрывается, пометка «не одобрена» остаётся', async () => {
    const r = await rig({ approvalsFile: (u) => (fs.writeFileSync(path.join(u, 'blocker'), ''), path.join(u, 'blocker', 'action-approvals.json')) });
    const o = await r.open('global');
    const state = { ...o.state, actions: { global: { version: 1, entries: [LINT] }, workspace: o.state.actions?.workspace } };
    const reply = await r.service.save(saveRequest(state, 'global', o.base));
    assert.equal(reply.approvalsFailed, true);
    const outcome = saveOutcome(reply);
    assert.equal(outcome.close, false);
    assert.equal(outcome.message, APPROVALS_NOT_SAVED);
    const again = await r.open('global');
    assert.ok(actionMarks(rowOf(again.rows, 'tree', 'Линт'), again.approved, false).includes(NOT_APPROVED_MARK));
    assert.deepEqual(saveOutcome({}), { close: true, message: '' });
  });
});

describe('окно «Кнопки»: группа «Дерево» и форма действия', () => {
  it('ST-22007 AC-2: запись, принятая от сессии, - в группе «Дерево», помечена «не одобрена», жест и сочетание пустые', async () => {
    const r = await rig();
    await r.service.add('s1', { place: 'tree', label: 'Проверка', kind: 'console', mode: 'background', text: 'make check {name}' });
    const o = await r.open();
    const tree = o.view.groups.find((g) => g.place === 'tree');
    assert.equal(tree?.title, GROUP_TITLES.tree);
    const row = rowOf(tree?.rows ?? [], 'tree', 'Проверка');
    assert.ok(actionMarks(row, o.approved, false).includes(NOT_APPROVED_MARK));
    assert.equal(row.hotkey, undefined);
    assert.equal(row.action?.gesture, undefined);
    // Встроенные пункты рядом, помечены «встроенное».
    assert.ok(actionMarks(rowOf(tree?.rows ?? [], 'tree', 'Копировать путь'), o.approved, false).includes(BUILTIN_MARK));
    assert.deepEqual(actionFormFields('tree', 'builtin'), ['label', 'hotkey', 'gesture']);
  });

  it('ST-22007 AC-9: режим, применимость, маска и жест из перечня сохраняются; смена вида на «Текст агенту» убирает режим; занятый жест отмечен «занят»', async () => {
    assert.deepEqual(actionFormFields('tree', 'console'), ['label', 'kind', 'text', 'mode', 'applies', 'mask', 'gesture', 'hotkey', 'description']);
    assert.deepEqual(actionFormFields('tree', 'agent'), ['label', 'kind', 'text', 'submit', 'applies', 'mask', 'gesture', 'hotkey', 'description']);
    assert.deepEqual(actionFormFields('bar', 'console'), ['label', 'kind', 'text', 'mode', 'hotkey', 'description']);
    assert.equal(chipNames('tree').length, 8);
    assert.equal(chipNames('bar').length, 3);
    const r = await rig();
    r.writeOwn('workspace', [{ place: 'tree', label: 'Объясни', text: 'объясни {rel}', gesture: 'alt+left' }, { place: 'tree', label: 'Сборка', kind: 'console', mode: 'terminal', text: 'make {name}' }]);
    const o = await r.open();
    const set = setActionFields(actionCtx(o.state, 'workspace'), 'tree', 'Сборка', { mode: 'background', applies: 'file', mask: '*.mk, Makefile', gesture: 'ctrl+middle' });
    assert.ok(set.ok);
    const files = writeActionEntries(o.state, 'workspace', set.entries);
    assert.ok(!('error' in files));
    const state = { ...o.state, commands: { ...o.state.commands, workspace: files.commands }, actions: { global: o.state.actions?.global, workspace: files.actions } };
    assert.deepEqual(await r.service.save(saveRequest(state, 'workspace', o.base)), {});
    const saved = await r.record('tree', 'Сборка');
    assert.equal(saved?.mode, 'background');
    assert.equal(saved?.applies, 'file');
    assert.equal(saved?.mask, '*.mk, Makefile');
    assert.equal(saved?.gesture, 'ctrl+middle');
    // Смена вида: режим уходит из записи и из формы.
    const o2 = await r.open();
    const agent = setActionFields(actionCtx(o2.state, 'workspace'), 'tree', 'Сборка', kindPatch('agent'));
    assert.ok(agent.ok);
    const entry = agent.entries.find((e) => e.label === 'Сборка');
    assert.equal(entry?.mode, undefined);
    assert.equal(entry?.kind, undefined);
    const files2 = writeActionEntries(o2.state, 'workspace', agent.entries);
    assert.ok(!('error' in files2));
    const state2 = { ...o2.state, actions: { global: undefined, workspace: files2.actions } };
    const row2 = rowOf(buttonsView(state2, 'workspace').groups.flatMap((g) => g.rows), 'tree', 'Сборка');
    assert.equal(row2.action?.kind, 'agent');
    assert.equal(row2.action?.mode, undefined);
    assert.equal(actionFormFields('tree', row2.action?.kind ?? 'agent').includes('mode'), false);
    assert.deepEqual(kindPatch('console'), { kind: 'console', mode: 'terminal', submit: undefined });
    // Жест «Объясни» занят: у другой записи он подписан, на macOS Ctrl читается Cmd.
    const tree = o2.view.groups.find((g) => g.place === 'tree')?.rows ?? [];
    const choices = gestureChoices(tree, 'Сборка', false);
    assert.deepEqual(choices.find((c) => c.value === 'alt+left'), { value: 'alt+left', text: 'Alt+левый клик - занят: Объясни', takenBy: 'Объясни' });
    assert.equal(choices.length, 10);
    assert.equal(gestureChoices(tree, 'Объясни', false).find((c) => c.value === 'alt+left')?.takenBy, undefined);
    assert.equal(gestureChoices(tree, null, true).find((c) => c.value === 'ctrl+left')?.text, 'Cmd+левый клик');
  });

  it('FR-22018: порядок встроенного пункта дерева меняется записью слоя без текста; commands не трогается', async () => {
    const r = await rig();
    const o = await r.open();
    const ctx = actionCtx(o.state, 'workspace');
    const moved = moveActionRow(ctx, 'tree', 0, 2);
    assert.ok(moved.ok);
    const files = writeActionEntries(o.state, 'workspace', moved.entries);
    assert.ok(!('error' in files));
    assert.equal(files.commands, o.state.commands.workspace);
    const state = { ...o.state, actions: { global: undefined, workspace: files.actions } };
    const tree = buttonsView(state, 'workspace').groups.find((g) => g.place === 'tree')?.rows.map((x) => x.label);
    assert.deepEqual(tree?.slice(0, 3), ['Копировать относительный путь', 'Вставить путь в сессию', 'Копировать путь']);
  });
});
