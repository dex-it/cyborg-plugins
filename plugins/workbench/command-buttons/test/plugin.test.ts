import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkPlugin } from '@cyborg-harness/core/plugin-check';
import type { InlinePlugin } from '@cyborg-harness/testing';
import { CHANNELS } from '../index.ts';
import { home, rig, until } from './kit.ts';

const four = [
  { label: 'Сливай', text: 'сливай', submit: true, hotkey: 'F1' },
  { label: 'Вставка', text: 'вставь это', hotkey: 'Alt+S' },
  { label: 'Ветка', text: 'ветка {branch}', submit: true },
  { label: 'PR', text: 'смерджи {pr}', submit: true },
  { label: 'Задача', text: 'задача {task}' },
];

describe('плагин command-buttons', () => {
  it('проверка состава: манифест, файлы, правило импортов - без замечаний; права - только чтение воркспейса и показ своих данных', async () => {
    const report = await checkPlugin(home, { ignore: ['dist'], declarationPackages: ['@cyborg-plugins/contracts'] } as never);
    assert.deepEqual(report.problems, []);
  });

  it('каналы ai-cyborg -> команды плагина', async () => {
    const manifest = JSON.parse(await readFile(path.join(home, 'manifest.json'), 'utf8')) as { commands: Record<string, unknown>; requires: Record<string, string> };
    for (const command of Object.values(CHANNELS)) assert.ok(command in manifest.commands, command);
    assert.deepEqual(Object.keys(manifest.requires), ['cyborg.sessions'], 'цикл с трекерами разорван: от них плагин не зависит');
  });

  it('без файлов кнопок на полосе только настройка набора (D-40: встроенных кнопок нет)', async () => {
    await using t = await rig();
    assert.deepEqual(await t.labels(), ['⚙']);
  });

  it('нажатие: с submit - текст и Enter отдельной записью, без него - только текст', async () => {
    await using t = await rig({ commands: four });
    await until('набор прочитан', async () => (await t.labels()).length === 6);
    await t.bar.press('s1', 'Сливай');
    assert.deepEqual(t.fake.sent, [['s1', 'сливай'], ['s1', '\r']]);
    t.fake.sent.length = 0;
    await t.bar.press('s1', 'Вставка');
    assert.deepEqual(t.fake.sent, [['s1', 'вставь это']]);
  });

  it('подстановки: ветка каталога сессии, задача Jira и ссылка задачи из меток, PR из метки и по ветке; отказ называет причину и ничего не шлёт', async () => {
    await using t = await rig({ commands: four });
    await until('набор прочитан', async () => (await t.labels()).length === 6);
    await t.bar.press('s1', 'Ветка');
    assert.deepEqual(t.fake.sent.map((s) => s[1]), ['ветка main', '\r']);

    t.fake.sent.length = 0;
    await t.bar.press('s1', 'Задача');
    assert.deepEqual(t.fake.sent, []);
    assert.equal(await t.notice(), 'Задача: {task}: сессия начата не из задачи');
    t.fake.labels.set('s1', { task: { key: 'p1\0jira:DEX-12', title: 'DEX-12 x' } });
    await t.bar.press('s1', 'Задача');
    t.fake.labels.set('s1', { task: { key: 'p1\0github:o/r#7', title: '#7', url: 'https://github.com/o/r/issues/7' } });
    await t.bar.press('s1', 'Задача');
    assert.deepEqual(t.fake.sent.map((s) => s[1]), ['задача DEX-12', 'задача https://github.com/o/r/issues/7']);

    t.fake.sent.length = 0;
    await t.bar.press('s1', 'PR');
    assert.deepEqual(t.fake.sent, []);
    assert.equal(await t.notice(), 'PR: у ветки main нет открытого PR/MR');
    t.fake.lookup = new Error('gh не вошёл');
    await t.bar.press('s1', 'PR');
    assert.equal(await t.notice(), 'PR: не удалось получить PR/MR: gh не вошёл');
    t.fake.lookup = { url: 'https://github.com/o/r/pull/5' };
    await t.bar.press('s1', 'PR');
    t.fake.labels.set('s1', { mr: { key: 'm', title: '!1', url: 'https://github.com/o/r/pull/1' } });
    await t.bar.press('s1', 'PR');
    assert.deepEqual(t.fake.sent.map((s) => s[1]).filter((s) => s !== '\r'), ['смерджи https://github.com/o/r/pull/5', 'смерджи https://github.com/o/r/pull/1']);
  });

  it('без поставщика PR и без ветки - понятный отказ; смена каталога сессии берётся из событий', async () => {
    await using t = await rig({ commands: four, lookup: false });
    await until('набор прочитан', async () => (await t.labels()).length === 6);
    await t.bar.press('s1', 'PR');
    assert.equal(await t.notice(), 'PR: PR/MR искать нечем: плагин трекеров не включён');
    t.fake.branch = null;
    await t.bar.press('s1', 'Ветка');
    assert.equal(await t.notice(), 'Ветка: {branch}: у сессии нет ветки git');
    assert.deepEqual(t.fake.sent, []);
  });

  it('завершившейся сессии команда не уходит, причина у полосы', async () => {
    await using t = await rig({ commands: four });
    await until('набор прочитан', async () => (await t.labels()).length === 6);
    t.fake.emit({ sessionId: 's1', title: 'сессия', change: { type: 'exit', code: 0 } } as never);
    await until('выход замечен', async () => {
      await t.bar.press('s1', 'Сливай');
      return (await t.notice()) === 'Сливай: сессия завершена, команда не отправлена';
    });
  });

  it('сочетания в реестре ядра есть, только пока сессия на экране; не по повтору и не в поле ввода', async () => {
    await using t = await rig({ commands: four });
    await until('набор прочитан', async () => (await t.labels()).length === 6);
    assert.equal(t.kernel.keybinding('F1'), undefined);
    await t.bar.shown('s1');
    assert.equal(t.kernel.keybinding('F1', { focus: 'terminal' })?.command, 'command-buttons.press');
    assert.deepEqual(t.kernel.keybinding('F1')?.args, ['Сливай']);
    assert.equal(t.kernel.keybinding('F1', { repeat: true }), undefined);
    assert.equal(t.kernel.keybinding('F1', { focus: 'text' }), undefined);
    await t.kernel.run('command-buttons.press', 'Сливай');
    assert.deepEqual(t.fake.sent.map((s) => s[1]), ['сливай', '\r']);
    await t.bar.shown(null);
    assert.equal(t.kernel.keybinding('F1'), undefined);
  });

  it('сочетание, занятое другим плагином, не перехватывается: замечание у полосы', async () => {
    const rival: InlinePlugin = {
      manifest: { id: 'a-rival', version: '1.0.0', engines: { cyborg: '^1' }, commands: { 'a-rival.go': {} }, keybindings: [{ key: 'F1', command: 'a-rival.go' }] },
      module: { activate: (ctx) => void ctx.commands.register('a-rival.go', () => undefined) },
    };
    await using t = await rig({ commands: four, extra: [rival] });
    await until('набор прочитан', async () => (await t.labels()).length === 6);
    await t.bar.shown('s1');
    assert.equal(t.kernel.keybinding('F1')?.pluginId, 'a-rival');
    assert.match((await t.bar.state('s1')).notice?.title ?? '', /«Сливай»: сочетание F1 занято/);
  });

  it('commands:save: проверка у владельца, отказ не пишет файл; общий битый файл не затирается; слоя проекта пока нет', async () => {
    await using t = await rig();
    const save = (text: string, scope: string) => t.kernel.run(CHANNELS['commands:save'], text, scope) as Promise<{ error?: string }>;
    assert.match((await save('[', 'global')).error ?? '', /Не JSON/);
    assert.match((await save('[{"label":"x"}]', 'нет')).error ?? '', /Неизвестный набор кнопок/);
    assert.deepEqual(await save('[]', 'workspace'), { error: 'Проект не выбран' });
    assert.deepEqual(await save('[{"label":"Общая","text":"о"}]', 'global'), {});
    await until('полоса обновилась', async () => (await t.labels()).includes('Общая'));
    assert.deepEqual(JSON.parse(await readFile(path.join(t.dataDir, 'commands.json'), 'utf8')), [{ label: 'Общая', text: 'о' }]);
    await writeFile(path.join(t.dataDir, 'commands.json'), '{битый');
    assert.match((await save('[]', 'global')).error ?? '', /не разобран/);
    assert.equal(await readFile(path.join(t.dataDir, 'commands.json'), 'utf8'), '{битый');
  });

  it('buttons:save: файл, изменившийся после открытия окна, не затирается', async () => {
    await using t = await rig({ commands: [four[0]] });
    const save = (request: unknown) => t.kernel.run(CHANNELS['buttons:save'], request) as Promise<{ error?: string }>;
    assert.equal((await save({ scope: 'global', commands: [], base: { commands: [] } })).error, 'Кнопки изменились на диске после открытия окна');
    assert.deepEqual(await save({ scope: 'global', commands: [], base: { commands: [four[0]] } }), {});
  });

  it('cyborg.prompts: встроенный шаблон, свой из prompts.json, негодный и нечитаемый - отказ с причиной', async () => {
    await using t = await rig();
    const prompts = t.probe.contracts.get('cyborg.prompts', 1)!;
    assert.equal(await prompts.template('mr.review'), '/dex-auto:auto review {mr_url}');
    assert.deepEqual(await t.kernel.run(CHANNELS['buttons:save'], { scope: 'global', commands: [], prompts: { 'mr.review': { text: 'смотри {mr_url}' } }, base: { commands: undefined, prompts: undefined } }), {});
    assert.equal(await prompts.template('mr.review'), 'смотри {mr_url}');
    await writeFile(path.join(t.dataDir, 'prompts.json'), '{битый');
    await assert.rejects(prompts.template('mr.ci'), /не разобран.*Кнопки/s);
  });

  it('меню «Воркспейс → Кнопки…» открывает окно; несохранённая правка при закрытии крестиком переспрашивается', async () => {
    await using t = await rig();
    await t.kernel.refreshMenus();
    assert.deepEqual(t.kernel.menus.filter((m) => m.pluginId === 'command-buttons').map((m) => [m.menu, m.title, m.command, m.enabled]), [['workspace', 'Кнопки…', 'command-buttons.edit', true]]);
    const opened = t.kernel.runMenuItem('command-buttons', 'edit');
    await until('окно', () => t.kernel.window.modal !== undefined);
    const draft = { layer: 'global', commands: { global: [{ label: 'a', text: 'b' }] }, prompts: null };
    await t.kernel.runOwn('command-buttons', 'command-buttons.unsaved', draft);
    assert.deepEqual(t.kernel.unsaved.map((u) => u.pluginId), ['command-buttons']);

    const first = t.kernel.window.modal!.id;
    t.kernel.closeModal('command-buttons', 'buttons', undefined);
    await until('вопрос', () => t.kernel.window.dialog !== undefined);
    t.kernel.answerDialog(t.kernel.window.dialog!.id, 'no');
    await until('окно вернулось с правкой', () => t.kernel.window.modal !== undefined && t.kernel.window.modal.id !== first);
    assert.deepEqual((t.kernel.modalFor('command-buttons', 'buttons')!.data as { restore?: unknown }).restore, draft);

    t.kernel.closeModal('command-buttons', 'buttons', null);
    await opened;
    assert.deepEqual(t.kernel.unsaved, []);
  });

  it('config:reveal: набор воркспейса показать нельзя (команда ядра плагинам закрыта)', async () => {
    await using t = await rig();
    await assert.rejects(t.kernel.run(CHANNELS['config:reveal'], 'commands'), /общий файл кнопок или файл промптов/);
  });
});
