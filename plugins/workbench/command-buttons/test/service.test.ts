// Запись слоя проекта (часть buttons-service.test.ts ai-cyborg) и разделитель наборов на полосе: слой проекта подставной, его файл - задача #116.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CommandBar } from '../bar.ts';
import { ButtonsService } from '../service.ts';

function fake(name: string | null = 'демо') {
  const files: { commands: unknown; prompts: unknown; project: unknown } = { commands: [{ label: 'Общая', text: 'о', submit: true }], prompts: undefined, project: undefined };
  const service = new ButtonsService({
    mac: false,
    commands: { read: async () => ({ raw: files.commands }), saveCommands: async (c) => void (files.commands = c) },
    prompts: { read: async () => ({ raw: files.prompts }), savePrompts: async (p) => void (files.prompts = p) },
    project: { name: () => name, load: () => files.project, save: async (c) => void (files.project = c) },
  });
  return { files, service };
}

describe('набор полосы', () => {
  it('кнопки проекта идут за общими через разделитель', () => {
    const bar = new CommandBar({ mac: false, isExited: () => false, send: async () => undefined, values: async () => ({}), changed: () => undefined });
    bar.setConfig({ global: [{ label: 'Общая', text: 'о' }], workspace: [{ label: 'Своя', text: 'с' }] });
    assert.deepEqual(bar.state('s').items.map((i) => [i.label, i.separated ?? false]), [['Общая', false], ['Своя', true], ['⚙', false]]);
  });
});

describe('запись слоя проекта', () => {
  it('в файл проекта пишутся только поля, отличные от общей кнопки; общий слой не тронут', async () => {
    const { files, service } = fake();
    assert.deepEqual(await service.save({ scope: 'workspace', commands: [{ label: 'Общая', text: 'о', submit: true, hotkey: 'F6' }], base: { commands: undefined } }), {});
    assert.deepEqual(files.project, [{ label: 'Общая', hotkey: 'F6' }]);
    assert.deepEqual(files.commands, [{ label: 'Общая', text: 'о', submit: true }]);
  });

  it('промпты в слое проекта не пишутся; отказ проверки не меняет файлы; без проекта записи нет', async () => {
    const { files, service } = fake();
    assert.match((await service.save({ scope: 'workspace', commands: [], prompts: {}, base: { commands: undefined } })).error ?? '', /только во всех проектах/);
    const reply = await service.save({ scope: 'workspace', commands: [{ label: 'x' }], base: { commands: undefined } });
    assert.ok(reply.error && reply.issues?.length);
    assert.equal(files.project, undefined);
    assert.equal((await fake(null).service.save({ scope: 'workspace', commands: [], base: { commands: undefined } })).error, 'Проект не выбран');
  });
});
