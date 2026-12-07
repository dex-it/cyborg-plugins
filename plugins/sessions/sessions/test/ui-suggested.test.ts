// Кнопка модели на общей полосе (FR-12002, FR-12003, FR-12008, FR-12011): отказы, которые на настоящем ядре не поймать по времени - сессия вышла или агент
// спросил за паузу перед Enter, предложение снято, пока искали значение подстановки.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BarView } from '../bar.ts';
import { commandBars, type CommandBars } from '../ui/command-bar.ts';
import { NO_OFFER, SUBMIT_DELAY_MS, type Offer } from '../ui/suggested.ts';
import { SUBMIT_DELAY_MS as INPUT_DELAY_MS } from '../input.ts';
import { FakeElement, until, withDocument } from './dom.ts';

const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS + 80));

type Expanded = { text: string } | { reason: string };

interface Rig {
  show(offer: Offer): void;
  writes: string[];
  calls: unknown[][];
  menus: string[][];
  state: { exited: boolean; fail?: string; focused: number; view: BarView; expand: () => Promise<Expanded> };
  body: FakeElement;
  bars: CommandBars;
  buttons(): FakeElement[];
  click(index?: number): void;
  said(): string;
}

const EMPTY: BarView = { items: [], notices: [], saves: false };

async function bar(body: (r: Rig) => Promise<void>): Promise<void> {
  await withDocument(async () => {
    const writes: string[] = [];
    const calls: unknown[][] = [];
    const menus: string[][] = [];
    const root = new FakeElement('div');
    const state: Rig['state'] = { exited: false, focused: 0, view: EMPTY, expand: async () => ({ text: '' }) };
    let offer = NO_OFFER;
    const bars = commandBars(
      async (command, ...args) => {
        calls.push([command, ...args]);
        if (command === 'sessions.bar') return state.view;
        if (command === 'sessions.bar-expand') return state.expand();
        return undefined;
      },
      () => ({
        body: root as unknown as HTMLElement,
        sessionId: 's1',
        exited: state.exited,
        model: {
          offer: () => offer,
          exited: () => state.exited,
          write: async (data) => {
            if (state.fail) throw new Error(state.fail);
            writes.push(data);
          },
        },
        fit: () => undefined,
        focus: () => void state.focused++,
      }),
      () => true,
      async (items) => {
        menus.push(items.map((i) => i.label));
        return items[0]?.id;
      },
    );
    const buttons = () => root.byClass('command-button');
    try {
      await body({
        writes,
        calls,
        menus,
        state,
        body: root,
        bars,
        buttons,
        show: (next) => {
          offer = next;
          bars.refresh();
        },
        click: (index = 0) => buttons()[index]?.click(),
        said: () => root.byClass('command-notice')[0]?.textContent ?? '',
      });
    } finally {
      bars.dispose();
    }
  });
}

const go = { label: 'Да', text: 'продолжай', submit: true };

describe('нажатие предложенной кнопки', () => {
  it('пауза перед Enter та же, что у вставки плагином', () => {
    assert.equal(SUBMIT_DELAY_MS, INPUT_DELAY_MS);
  });

  it('пока идёт отправка, второе нажатие ничего не добавляет', () =>
    bar(async (r) => {
      r.show({ actions: [go], ready: true });
      r.click();
      r.click();
      await wait();
      assert.deepEqual(r.writes, ['продолжай', '\r']);
      assert.equal(r.state.focused, 1);
    }));

  it('за паузу сессия вышла или агент спросил - Enter не уходит, причина названа', () =>
    bar(async (r) => {
      r.show({ actions: [go], ready: true });
      r.click();
      r.state.exited = true;
      await wait();
      assert.deepEqual(r.writes, ['продолжай']);
      assert.equal(r.said(), 'Да: сессия завершилась, Enter не отправлен');
      r.state.exited = false;
      r.show({ actions: [go], ready: true });
      r.click();
      r.show({ actions: [], ready: false });
      await wait();
      assert.deepEqual(r.writes, ['продолжай', 'продолжай']);
      assert.equal(r.said(), 'Да: агент больше не ждёт реплики, Enter не отправлен');
      assert.equal(r.buttons().length, 0, 'предложение снято, а причина осталась видна');
    }));

  it('вышедшая сессия и отказ записи: текст не уходит, причина названа', () =>
    bar(async (r) => {
      r.show({ actions: [go], ready: true });
      r.state.fail = 'нет процесса';
      r.click();
      await wait();
      assert.equal(r.said(), 'Да: нет процесса');
      r.state.exited = true;
      r.click();
      assert.equal(r.said(), 'Да: сессия завершена, команда не отправлена');
      assert.deepEqual(r.writes, []);
    }));

  it('подстановки раскрывает набор кнопок; отказ и значение с «!» или «/» в начале не уходят с Enter', () =>
    bar(async (r) => {
      const push = { label: 'Ветка', text: 'пуш {branch} и {branch}, задача {task}', submit: true };
      r.show({ actions: [push], ready: true });
      r.state.expand = async () => ({ reason: '{branch}: у сессии нет ветки git' });
      r.click();
      await until(() => r.said() === 'Ветка: {branch}: у сессии нет ветки git', 'отказ');
      assert.deepEqual(r.writes, []);
      r.state.expand = async () => ({ text: 'пуш x и x, задача T-1' });
      r.click();
      await until(() => r.writes.length === 2, 'отправка');
      assert.deepEqual(r.writes, ['пуш x и x, задача T-1', '\r']);
      assert.deepEqual(r.calls.filter((c) => c[0] === 'sessions.bar-expand').at(-1), ['sessions.bar-expand', 's1', push.text]);
      assert.equal(r.said(), '', 'после отправки сообщения нет');
      r.writes.length = 0;
      const bare = { label: 'Ссылка', text: '{pr}', submit: true };
      r.show({ actions: [bare], ready: true });
      r.state.expand = async () => ({ text: '!rm' });
      r.click();
      await until(() => r.said() === 'Ссылка: после подстановки реплика начинается с «!», текст не отправлен', 'отказ по «!»');
      assert.deepEqual(r.writes, []);
      r.state.expand = async () => ({ text: '/clear' });
      r.click();
      await wait();
      assert.deepEqual(r.writes, ['/clear'], 'команда агента только вставляется');
    }));

  it('пока искали значение, предложение сняли или сессия вышла: текст не уходит', () =>
    bar(async (r) => {
      const action = { label: 'PR', text: 'смерджи {pr}', submit: true };
      let answer: (value: Expanded) => void = () => undefined;
      r.state.expand = () => new Promise<Expanded>((resolve) => (answer = resolve));
      r.show({ actions: [action], ready: true });
      r.click();
      await until(() => r.said() === 'PR: ищу {pr}…', 'идёт поиск');
      r.show({ actions: [], ready: false });
      answer({ text: 'смерджи url' });
      await until(() => r.said() === 'PR: предложение уже снято, текст не отправлен', 'снято');
      r.show({ actions: [action], ready: true });
      r.click();
      r.state.exited = true;
      answer({ text: 'смерджи url' });
      await until(() => r.said() === 'PR: сессия завершилась, команда не отправлена', 'вышла');
      assert.deepEqual(r.writes, []);
    }));
});

describe('общая полоса (FR-12008, FR-12011)', () => {
  const view: BarView = {
    items: [
      { source: 'command-buttons', id: 'Мердж', label: 'Мердж', title: 'смерджи', submit: true },
      { source: 'command-buttons', id: 'gear', label: '⚙', title: 'Кнопки…', submit: true, always: true },
    ],
    notices: [{ source: 'command-buttons', text: 'Кнопки: замечаний 1', warn: true }],
    saves: true,
  };
  const names = (r: Rig): string[] => r.buttons().map((b) => b.byClass('label')[0]?.textContent ?? b.textContent);

  it('предложенные - в той же полосе после заданных и перед ⚙; правая кнопка даёт «Сохранить как кнопку…» с полями предложения', () =>
    bar(async (r) => {
      r.state.view = view;
      r.show({ actions: [{ label: 'Да', text: 'продолжай', description: 'дальше' }], ready: true });
      await until(() => r.buttons().length === 3, 'полоса');
      assert.deepEqual(names(r), ['Мердж', '✦ Да', '⚙']);
      assert.equal(r.body.byClass('command-bar').length, 1);
      const right = r.buttons()[1]!.fire('contextmenu', { clientX: 1, clientY: 2 });
      assert.equal(right.prevented, true);
      await until(() => r.calls.some((c) => c[0] === 'sessions.bar-draft'), 'черновик');
      assert.deepEqual(r.menus, [['Сохранить как кнопку…']]);
      assert.deepEqual(r.calls.find((c) => c[0] === 'sessions.bar-draft'), ['sessions.bar-draft', { label: 'Да', text: 'продолжай', submit: false, description: 'дальше' }]);
      assert.deepEqual(r.writes, [], 'меню в сессию не пишет');
    }));

  it('сохранять некуда - меню у предложенной нет; пока идёт отправка предложенной, кнопка набора не жмётся', () =>
    bar(async (r) => {
      r.state.view = { ...view, saves: false };
      r.show({ actions: [go], ready: true });
      await until(() => r.buttons().length === 3, 'полоса');
      assert.equal(r.buttons()[1]!.fire('contextmenu', { clientX: 1, clientY: 2 }).prevented, false);
      r.click(1);
      r.click(0);
      assert.equal(r.calls.filter((c) => c[0] === 'sessions.bar-press').length, 0);
      await wait();
      r.click(0);
      assert.equal(r.calls.filter((c) => c[0] === 'sessions.bar-press').length, 1);
    }));
});
