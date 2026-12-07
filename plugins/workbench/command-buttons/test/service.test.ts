// Полоса без интерфейса: разделитель наборов, меню кнопки, уведомление о записи сессии с отменой и пометка «новая» (command-bar.ts ai-cyborg).

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CHANGE_ITEM, CLOSE_ITEM, CommandBar, EDIT_ITEM, NOTICE_EDIT_ITEM, OFF_ITEM, UNDO_ITEM, type BarDeps, type WindowRequest } from '../bar.ts';
import type { ButtonsNotice } from '../service.ts';

function rig(over: Partial<BarDeps> = {}) {
  const opened: WindowRequest[] = [];
  const disabled: string[] = [];
  const undone: number[] = [];
  const bar = new CommandBar({
    mac: false,
    isExited: () => false,
    send: async () => undefined,
    values: async () => ({}),
    changed: () => undefined,
    openWindow: (request) => void opened.push(request),
    disable: async (label) => (disabled.push(label), {}),
    undo: async (id) => (undone.push(id), {}),
    ...over,
  });
  return { bar, opened, disabled, undone };
}
const config = { global: [{ label: 'Общая', text: 'о' }], workspace: [{ label: 'Своя', text: 'с' }], projectName: 'демо' };
const notice: ButtonsNotice = { verb: 'added', place: 'bar', label: 'Своя', hotkey: 'F2', took: ['Общая'], undo: 7, layer: 'workspace' };

describe('набор полосы', () => {
  it('кнопки проекта идут за общими через разделитель', () => {
    const { bar } = rig();
    bar.setConfig(config);
    assert.deepEqual(bar.state('s').items.map((i) => [i.label, i.separated ?? false]), [['Общая', false], ['Своя', true], ['⚙', false]]);
  });

  it('меню кнопки: «Изменить…» у всех, «Выключить в этом проекте» - только у общей при проекте', async () => {
    const { bar, opened, disabled } = rig();
    bar.setConfig(config);
    const menu = (label: string) => bar.state('s').items.find((i) => i.label === label)?.menu?.map((m) => m.label);
    assert.deepEqual(menu('Общая'), ['Изменить «Общая»…', 'Выключить в этом проекте']);
    assert.deepEqual(menu('Своя'), ['Изменить «Своя»…']);
    assert.equal(menu('⚙'), undefined);
    await bar.press('s', `${CHANGE_ITEM}Общая`);
    await bar.press('s', `${OFF_ITEM}Общая`);
    await bar.press('s', EDIT_ITEM);
    assert.deepEqual(opened, [{ place: 'bar', label: 'Общая' }, {}]);
    assert.deepEqual(disabled, ['Общая']);
    bar.setConfig({ global: config.global, workspace: undefined, projectName: null });
    assert.deepEqual(menu('Общая'), ['Изменить «Общая»…']);
  });

  it('отказ выключения виден у полосы', async () => {
    const { bar } = rig({ disable: async () => ({ error: 'файл проекта не записан' }) });
    bar.setConfig(config);
    await bar.press('s', `${OFF_ITEM}Общая`);
    assert.equal(bar.state('s').notice?.text, 'Общая: файл проекта не записан');
    bar.dispose();
  });
});

describe('уведомление о записи сессии (FR-12014)', () => {
  it('только у вызвавшей сессии, с «Отменить», «Изменить…» и ✕; кнопка помечена «новая», пока на неё не навели', async () => {
    const { bar, opened } = rig();
    bar.setConfig(config);
    bar.announce('s', notice);
    assert.equal(bar.state('s').notice?.text, 'Сессия добавила кнопку «Своя» (F2); сочетание взято у «Общая»');
    assert.deepEqual(bar.state('s').notice?.actions?.map((a) => a.label), ['Отменить', 'Изменить…', '✕']);
    assert.equal(bar.state('другая').notice, undefined);
    assert.equal(bar.state('s').items.find((i) => i.label === 'Своя')?.fresh, true);
    assert.deepEqual(bar.fresh, ['bar:своя']);
    bar.seen('bar:своя');
    assert.equal(bar.state('s').items.find((i) => i.label === 'Своя')?.fresh, undefined);
    await bar.press('s', NOTICE_EDIT_ITEM);
    assert.deepEqual(opened, [{ layer: 'workspace', place: 'bar', label: 'Своя' }]);
  });

  it('держится после нажатия другой кнопки, закрывается ✕ или следующим', async () => {
    const { bar } = rig();
    bar.setConfig(config);
    bar.announce('s', notice);
    await bar.press('s', 'Общая');
    assert.match(bar.state('s').notice?.text ?? '', /добавила кнопку «Своя»/);
    bar.announce('s', { verb: 'disabled', place: 'bar', label: 'Общая', undo: 8, layer: 'all' });
    assert.equal(bar.state('s').notice?.text, 'Сессия выключила кнопку «Общая»');
    await bar.press('s', CLOSE_ITEM);
    assert.equal(bar.state('s').notice, undefined);
  });

  it('«Отменить» зовёт отмену своего вызова; отказ называет причину', async () => {
    const asked: number[] = [];
    const { bar } = rig({ undo: async (id) => (asked.push(id), { error: 'изменили после вызова' }) });
    bar.setConfig(config);
    bar.announce('s', notice);
    await bar.press('s', UNDO_ITEM);
    assert.deepEqual(asked, [7]);
    assert.equal(bar.state('s').notice?.text, 'изменили после вызова');
    bar.dispose();
  });
});
