// Полоса кнопок в виде (`cyborg.session-bar` 1.1): меню по правой кнопке мыши, пометка «новая» и кнопки сообщения идут поставщику тем же `bar-press`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BarView } from '../bar.ts';
import { commandBars, type BarMenu } from '../ui/command-bar.ts';
import { NO_OFFER } from '../ui/suggested.ts';
import { FakeElement, until, withDocument } from './dom.ts';

const view: BarView = {
  items: [
    { source: 'command-buttons', id: 'Мердж', label: 'Мердж', title: 'смерджи', submit: true, fresh: true, menu: [{ id: 'change', label: 'Изменить «Мердж»…' }] },
    { source: 'command-buttons', id: 'gear', label: '⚙', title: 'Кнопки…', submit: true, always: true },
  ],
  notices: [{ source: 'command-buttons', text: 'Сессия добавила кнопку «Мердж»', actions: [{ id: 'undo', label: 'Отменить' }] }],
  saves: false,
};

test('меню кнопки, «новая» и «Отменить»: выбор уходит поставщику своей кнопки и своей сессии', async () => {
  await withDocument(async () => {
    const calls: unknown[][] = [];
    const menus: unknown[] = [];
    const body = new FakeElement('div');
    const menu: BarMenu = async (items, at) => {
      menus.push([items.map((i) => i.label), at]);
      return items[0]?.id;
    };
    const bars = commandBars(
      async (command, ...args) => {
        calls.push([command, ...args]);
        return command === 'sessions.bar' ? view : undefined;
      },
      () => ({ body: body as unknown as HTMLElement, sessionId: 's1', exited: false, model: { offer: () => NO_OFFER, exited: () => false, write: async () => undefined }, fit: () => undefined, focus: () => undefined }),
      () => true,
      menu,
    );
    bars.refresh();
    const [fresh, gear] = await until(() => (body.byClass('command-button').length === 2 ? body.byClass('command-button') : undefined), 'полоса');
    assert.ok(fresh!.classList.contains('fresh'));
    assert.ok(!gear!.classList.contains('fresh'));

    fresh!.fire('mouseenter');
    const right = fresh!.fire('contextmenu', { clientX: 10, clientY: 20 });
    assert.equal(right.prevented, true);
    assert.equal(gear!.fire('contextmenu', { clientX: 1, clientY: 1 }).prevented, false, 'без меню правый клик не перехватывается');
    body.byClass('command-notice-action')[0]!.click();
    await until(() => calls.filter((c) => c[0] === 'sessions.bar-press').length === 2, 'нажатия');
    assert.deepEqual(menus, [[['Изменить «Мердж»…'], { x: 10, y: 20 }]]);
    assert.deepEqual(
      calls.filter((c) => c[0] !== 'sessions.bar' && c[0] !== 'sessions.bar-shown').toSorted(),
      [
        ['sessions.bar-press', 'command-buttons', 's1', 'change'],
        ['sessions.bar-press', 'command-buttons', 's1', 'undo'],
        ['sessions.bar-seen', 'command-buttons', 'Мердж'],
      ],
    );
  });
});
