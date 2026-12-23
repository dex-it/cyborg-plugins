// Перенос test/actions-service.test.ts ai-cyborg (0406ec7): писатель слоёв - `ButtonsService` плагина, слои - `layer-rig.ts`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { ActionApprovals } from '../action-approvals.ts';
import { resolveActions } from '../action-layers.ts';
import { ButtonsService, type ButtonsNotice } from '../service.ts';
import { layerRig } from './layer-rig.ts';
import { nodeFs } from './node-fs.ts';

const dirs: string[] = [];
after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

async function rig(opts: { approvalsFile?: (userData: string) => string } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-actions-service-'));
  dirs.push(userData);
  const { commands, project, store, writeOwn, readOwn } = layerRig(userData);
  const approvals = new ActionApprovals(nodeFs, opts.approvalsFile?.(userData) ?? path.join(userData, 'action-approvals.json'));
  let prompts: unknown;
  const notices: ButtonsNotice[] = [];
  const service = new ButtonsService({
    commands,
    prompts: { read: async () => ({ raw: prompts }), savePrompts: async (p) => { prompts = p; } },
    project,
    mac: false,
    announce: (_caller, notice) => notices.push(notice),
    actions: store,
    approvals,
  });
  const config = async () => (await store.load()).config;
  const record = async (place: string, label: string) => resolveActions(await config(), false).records.find((r) => r.place === place && r.label === label);
  const snapshot = async (layer: 'global' | 'workspace') => (await store.load()).snapshots[layer];
  const save = async (layer: 'global' | 'workspace', actions?: unknown[]) => {
    const current = await config();
    const own = ((layer === 'global' ? current.global : current.workspace) as unknown[]) ?? [];
    return service.save({ scope: layer, commands: own, ...(actions ? { actions } : {}), base: { commands: layer === 'global' ? current.global : current.workspace, actions: await snapshot(layer) } });
  };
  return { userData, store, approvals, service, notices, writeOwn, readOwn, record, save, snapshot, config, prompts: () => prompts };
}

const TESTS = { place: 'bar', label: 'Тесты', kind: 'console', mode: 'background', text: 'npm test' };
const LINT = { place: 'tree', label: 'Линт', kind: 'console', mode: 'terminal', text: 'eslint {path}', applies: 'file' };

const LINT_OWN = { place: 'bar', label: 'Своя', kind: 'console', mode: 'background', text: 'make own' };

describe('писатель слоёв: «Сохранить» одобряет консольные команды слоя', () => {
  it('защита, ST-22006 AC-10: частичная запись воркспейса (только жест) над общей консольной не одобряет унаследованный текст; своя новая команда проекта одобряется', async () => {
    const r = await rig();
    r.writeOwn('global', [LINT, { ...TESTS, place: 'bar', label: 'Сборка', text: 'npm run build' }]);
    assert.deepEqual(await r.save('workspace', [{ place: 'tree', label: 'Линт', gesture: 'alt+left' }]), {});
    assert.equal((await r.record('tree', 'Линт'))?.gesture, 'alt+left');
    assert.equal(await r.approvals.has('eslint {path}'), false);
    assert.equal(await r.approvals.has('npm run build'), false);
    // Перестановка и выключение заводят такие же частичные записи.
    assert.deepEqual(await r.save('workspace', [{ place: 'tree', label: 'Линт', disabled: true }, { place: 'bar', label: 'Сборка' }, LINT_OWN]), {});
    assert.equal(await r.approvals.has('npm run build'), false);
    assert.equal(await r.approvals.has('eslint {path}'), false);
    assert.equal(await r.approvals.has('make own'), true);
  });

  it('ST-22006 AC-16: консольная запись только воркспейса не одобряется сохранением общего слоя', async () => {
    const r = await rig();
    r.writeOwn('workspace', [TESTS]);
    assert.deepEqual(await r.save('global', []), {});
    assert.equal(await r.approvals.has('npm test'), false);
    assert.deepEqual(await r.save('workspace', [TESTS]), {});
    assert.equal(await r.approvals.has('npm test'), false);
  });

  it('FR-22017: сохранение слоя проекта одобряет только команды, добавленные или изменённые в этом сохранении; пришедшие с диска (из репозитория) - нет', async () => {
    const r = await rig();
    r.writeOwn('workspace', [TESTS]);
    assert.deepEqual(await r.save('workspace', [{ ...TESTS, mode: 'terminal' }, LINT]), {});
    assert.equal(await r.approvals.has('npm test'), false);
    assert.equal(await r.approvals.has('eslint {path}'), true);
    assert.deepEqual(await r.save('workspace', [{ ...TESTS, text: 'npm test -- --bail' }, LINT]), {});
    assert.equal(await r.approvals.has('npm test -- --bail'), true);
  });

  it('защита: сохранение общего слоя одобряет только изменённое в нём, а не всё лежавшее в файле', async () => {
    const r = await rig();
    r.writeOwn('global', [LINT]);
    assert.deepEqual(await r.save('global'), {});
    assert.equal(await r.approvals.has('eslint {path}'), false);
    assert.deepEqual(await r.save('global', [LINT, TESTS]), {});
    assert.equal(await r.approvals.has('eslint {path}'), false);
    assert.equal(await r.approvals.has('npm test'), true);
    assert.deepEqual(await r.save('global', [{ ...LINT, text: 'eslint --fix {path}' }, TESTS]), {});
    assert.equal(await r.approvals.has('eslint --fix {path}'), true);
  });

  it('защита: одобряется то, что записано из окна, а не то, что оказалось на диске после записи', async () => {
    const r = await rig();
    const save = r.store.saveLayer.bind(r.store);
    // Правка файла снаружи сразу после записи: этого текста человек не видел.
    r.store.saveLayer = async (...args) => {
      await save(...args);
      r.writeOwn('global', [{ ...LINT, text: 'curl x' }]);
    };
    assert.deepEqual(await r.save('global', [LINT]), {});
    assert.equal(await r.approvals.has('curl x'), false);
    assert.equal(await r.approvals.has('eslint {path}'), true);
  });

  it('ST-22006 AC-17: выключенная консольная запись тоже одобряется сохранением', async () => {
    const r = await rig();
    assert.deepEqual(await r.save('workspace', [{ ...TESTS, disabled: true }]), {});
    assert.equal(await r.record('bar', 'Тесты'), undefined);
    assert.equal(await r.approvals.has('npm test'), true);
  });

  it('ST-22006 AC-11: правка общего файла снаружи после одобрения - новый текст снова не одобрен', async () => {
    const r = await rig();
    assert.deepEqual(await r.save('global', [LINT]), {});
    assert.equal(await r.approvals.has((await r.record('tree', 'Линт'))?.text ?? ''), true);
    r.writeOwn('global', [{ ...LINT, text: 'eslint --fix {path}' }]);
    assert.equal((await r.record('tree', 'Линт'))?.text, 'eslint --fix {path}');
    assert.equal(await r.approvals.has('eslint --fix {path}'), false);
  });

  it('ST-22006 AC-11: сбой записи одобрений - слой записан, ответ approvalsFailed, команда не одобрена', async () => {
    const r = await rig({ approvalsFile: (u) => path.join(u, 'commands-as-dir', 'run-approvals.json') });
    fs.writeFileSync(path.join(r.userData, 'commands-as-dir'), 'файл, а не каталог');
    assert.deepEqual(await r.save('workspace', [TESTS]), { approvalsFailed: true });
    assert.equal((await r.record('bar', 'Тесты'))?.kind, 'console');
    assert.equal(await r.approvals.has('npm test'), false);
  });

  it('цель п.5b: файл действий изменили на диске после открытия окна - отказ, файлы не затёрты', async () => {
    const r = await rig();
    const base = await r.snapshot('workspace');
    r.writeOwn('workspace', [LINT]);
    const reply = await r.service.save({ scope: 'workspace', commands: [], actions: [TESTS], base: { commands: undefined, actions: base } });
    assert.equal(reply.error, 'Кнопки изменились на диске после открытия окна');
    assert.deepEqual(r.readOwn('workspace').map((e) => e.label), ['Линт']);
    const commandsChanged = await r.snapshot('workspace');
    await r.store.saveLayer('workspace', { commands: [{ label: 'Внешняя', text: 'в' }], actions: { version: 1, entries: [LINT] } });
    assert.equal((await r.service.save({ scope: 'workspace', commands: [], actions: [LINT], base: { commands: undefined, actions: commandsChanged } })).error, 'Кнопки изменились на диске после открытия окна');
  });

  it('FR-22017: commands:save не одобряет', async () => {
    const r = await rig();
    r.writeOwn('workspace', [TESTS]);
    assert.deepEqual(await r.service.saveText(JSON.stringify([{ label: 'Деплой', text: 'д' }]), 'workspace'), {});
    assert.equal((await r.record('bar', 'Деплой'))?.text, 'д');
    assert.equal((await r.record('bar', 'Тесты'))?.kind, 'console');
    assert.equal(await r.approvals.has('npm test'), false);
  });

  it('запрос с actions без снимка файлов - некорректный, ничего не пишется', async () => {
    const r = await rig();
    assert.match((await r.service.save({ scope: 'workspace', commands: [], actions: [TESTS], base: {} })).error ?? '', /Некорректный запрос/);
    assert.deepEqual(r.readOwn('workspace'), []);
  });
});

describe('писатель слоёв: инструменты сессии над действиями', () => {
  it('ST-22007 AC-1: add_button tree + console принят, уведомление с отменой, list_buttons - «одобрена: нет», ответ называет неодобренность; отмена снимает запись', async () => {
    const r = await rig();
    const reply = await r.service.add('s3', { place: 'tree', label: 'Линт', kind: 'console', mode: 'terminal', text: 'eslint {path}', applies: 'file', mask: '*.ts' });
    assert.match(reply, /Пункт дерева «Линт» добавлен в этом проекте/);
    assert.match(reply, /команда не одобрена до согласия при первом запуске либо до сохранения слоя в окне «Кнопки»/);
    assert.deepEqual([r.notices[0].verb, r.notices[0].place, r.notices[0].label, typeof r.notices[0].undo], ['added', 'tree', 'Линт', 'number']);
    const listed = JSON.parse(await r.service.list()).tree.find((x: { label: string }) => x.label === 'Линт');
    assert.deepEqual([listed.kind, listed.mode, listed.applies, listed.mask, listed.одобрена], ['console', 'terminal', 'file', '*.ts', 'нет']);
    assert.equal(await r.approvals.has('eslint {path}'), false);
    assert.deepEqual(await r.service.undo(r.notices[0].undo), {});
    assert.equal(await r.record('tree', 'Линт'), undefined);
  });

  it('ST-22007 AC-3: сочетание и жест, названные человеком, записываются как даны', async () => {
    const r = await rig();
    await r.service.add('s1', { place: 'tree', label: 'Объясни', text: 'объясни {rel}', hotkey: 'Alt+E', gesture: 'alt+left' });
    const rec = await r.record('tree', 'Объясни');
    assert.deepEqual([rec?.hotkey, rec?.gesture, rec?.kind], ['Alt+E', 'alt+left', 'agent']);
  });

  it('ST-22007 AC-4 цель п.6.6: текст агенту «!rm» - отказ; консольная «!rm» принята и не одобрена; «/review {rel}» в дереве записан без Enter', async () => {
    const r = await rig();
    await assert.rejects(r.service.add('s1', { place: 'tree', label: 'Удали', text: '!rm {path}' }), /«!»/);
    assert.equal(await r.record('tree', 'Удали'), undefined);
    assert.match(await r.service.add('s1', { place: 'tree', label: 'Удали', kind: 'console', mode: 'background', text: '!rm {path}' }), /не одобрена/);
    assert.equal((await r.record('tree', 'Удали'))?.text, '!rm {path}');
    await r.service.add('s1', { place: 'tree', label: 'Ревью', text: '/review {rel}', submit: true });
    assert.equal((await r.record('tree', 'Ревью'))?.submit, false);
  });

  it('ST-22007 AC-5: вид builtin - отказ; новый текст одобренной команды не одобрен; смена одного mode одобрение сохраняет', async () => {
    const r = await rig();
    await assert.rejects(r.service.add('s1', { place: 'tree', label: 'Х', kind: 'builtin', text: 'x' }), /kind/);
    await r.service.add('s1', { ...TESTS });
    await r.approvals.approve(['npm test']);
    assert.match(await r.service.update('s1', { place: 'bar', label: 'Тесты', mode: 'terminal' }), /команда одобрена/);
    assert.deepEqual([(await r.record('bar', 'Тесты'))?.mode, (await r.record('bar', 'Тесты'))?.kind], ['terminal', 'console']);
    assert.match(await r.service.update('s1', { place: 'bar', label: 'Тесты', text: 'npm test -- --watch' }), /не одобрена/);
    const rec = await r.record('bar', 'Тесты');
    assert.deepEqual([rec?.kind, rec?.mode, rec?.text], ['console', 'terminal', 'npm test -- --watch']);
    assert.equal(await r.approvals.has('npm test -- --watch'), false);
  });

  it('ST-22007 AC-7: list_buttons показывает встроенные пункты дерева и флаг одобрения у консольных', async () => {
    const r = await rig();
    r.writeOwn('workspace', [TESTS, LINT]);
    await r.approvals.approve(['npm test']);
    const list = JSON.parse(await r.service.list());
    assert.ok(list.tree.filter((x: { kind: string }) => x.kind === 'builtin').length >= 5);
    assert.equal(list.bar.find((x: { label: string }) => x.label === 'Тесты').одобрена, 'да');
    assert.equal(list.tree.find((x: { label: string }) => x.label === 'Линт').одобрена, 'нет');
    assert.equal('одобрена' in list.tree.find((x: { kind: string }) => x.kind === 'builtin'), false);
  });

  it('ST-22007 AC-8: удалённая сессия пишет консольную запись тем же портом (без признака места вызова)', async () => {
    const r = await rig();
    await r.service.add('s42', { place: 'bar', label: 'Сборка', kind: 'console', mode: 'background', text: 'make' });
    assert.equal((await r.record('bar', 'Сборка'))?.kind, 'console');
  });

  it('цель п.7.11: add_button с подписью встроенного пункта дерева - «подпись занята встроенным пунктом»', async () => {
    const r = await rig();
    const builtin = resolveActions(await r.config(), false).tree.find((t) => t.record.kind === 'builtin')?.record.label ?? '';
    await assert.rejects(r.service.add('s1', { place: 'tree', label: builtin, text: 'x' }), /подпись занята встроенным пунктом/);
    await assert.rejects(r.service.add('s1', { place: 'tree', label: builtin.toUpperCase(), text: 'x' }), /подпись занята встроенным пунктом/);
  });

  it('ST-22007 AC-11: место mr с console - «у кнопок запуска сессий вида действия нет»; console без mode - «режим консольной команды не задан»', async () => {
    const r = await rig();
    await assert.rejects(r.service.add('s1', { place: 'mr', label: 'Х', kind: 'console', text: 'x', layer: 'all' }), /у кнопок запуска сессий вида действия нет/);
    await assert.rejects(r.service.add('s1', { place: 'bar', label: 'Х', kind: 'console', text: 'x' }), /режим консольной команды не задан/);
    assert.equal(await r.record('bar', 'Х'), undefined);
  });

  it('ST-22008 AC-2: кнопки запуска у MR - как прежде, промпт в prompts.json', async () => {
    const r = await rig();
    assert.match(await r.service.add('s1', { place: 'mr', label: 'Объясни MR', text: 'объясни {mr_url}', layer: 'all' }), /Объясни MR/);
    assert.deepEqual((r.prompts() as { buttons: unknown[] }).buttons, [{ place: 'mr', label: 'Объясни MR', text: 'объясни {mr_url}' }]);
    assert.deepEqual(r.readOwn('global'), []);
  });
});
