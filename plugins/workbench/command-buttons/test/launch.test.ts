// cyborg.launch-buttons: что получают карточки трекеров (FR-12013, ST-12012).

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { launchState } from '../launch.ts';
import { rig, until } from './kit.ts';

const raw = {
  'mr.review': { text: 'мой {mr_url}', description: 'моё ревью' },
  buttons: [
    { place: 'mr', label: 'Объясни', text: 'объясни {mr_url}', description: 'что в MR' },
    { place: 'mr', label: 'Выключенная', text: 'в {mr_url}', disabled: true },
    { place: 'task', label: 'Негодная', text: '{mr_url}' },
    { place: 'jira', label: 'Разбери', text: 'разбери {jira_key}' },
  ],
};

describe('свои кнопки запуска для трекеров', () => {
  it('включённые по местам с подсказкой, негодная помечена, выключенной нет; подсказки встроенных - по id промпта', () => {
    const state = launchState(raw);
    assert.deepEqual(state.buttons.mr, [{ label: 'Объясни', title: 'что в MR\n\nобъясни {mr_url}' }]);
    assert.deepEqual(state.buttons.jira, [{ label: 'Разбери', title: 'разбери {jira_key}' }]);
    assert.equal(state.buttons.task.length, 1);
    assert.equal(state.buttons.task[0]?.bad, true);
    assert.match(state.buttons.task[0]?.title ?? '', /неизвестная подстановка \{mr_url\}/);
    assert.equal(state.hints['mr.review'], 'моё ревью\n\nмой {mr_url}');
    assert.deepEqual(Object.keys(state.hints).toSorted(), ['jira.start', 'mr.ci', 'mr.review', 'mr.rework', 'task.start']);
  });

  it('контракт: шаблон своей кнопки, отказ с причиной, onChange после записи окна', async () => {
    await using t = await rig();
    const launch = t.probe.contracts.get('cyborg.launch-buttons', 1)!;
    let changed = 0;
    await launch.onChange(() => void changed++);
    assert.deepEqual((await launch.state()).buttons.mr, []);
    assert.deepEqual(await t.kernel.run('command-buttons.buttons-save', { scope: 'global', commands: [], prompts: { buttons: [raw.buttons[0], raw.buttons[1]] }, base: { commands: undefined, prompts: undefined } }), {});
    await until('набор кнопок запуска изменился', () => changed === 1);
    assert.equal(await launch.template('mr', 'объясни'), 'объясни {mr_url}');
    await assert.rejects(launch.template('mr', 'Выключенная'), /выключена/);
    await assert.rejects(launch.template('mr', 'Нет такой'), /больше нет/);
    await writeFile(path.join(t.dataDir, 'prompts.json'), '{битый');
    await assert.rejects(launch.template('mr', 'Объясни'), /не разобран/);
    assert.deepEqual((await launch.state()).buttons.mr, []);
  });
});
