// Нажатие предложенной кнопки (FR-12002, FR-12008): отказы, которые на настоящем ядре не поймать по времени - сессия вышла или агент спросил за паузу перед Enter.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createSuggestedBar, SUBMIT_DELAY_MS, type SuggestedBar } from '../ui/suggested.ts';
import { SUBMIT_DELAY_MS as INPUT_DELAY_MS } from '../input.ts';
import { FakeElement, withDocument } from './dom.ts';

const wait = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, SUBMIT_DELAY_MS + 80));

interface Rig {
  bar: SuggestedBar;
  writes: string[];
  state: { exited: boolean; fail?: string; focused: number };
  click(index?: number): void;
  said(): string;
}

async function bar(body: (r: Rig) => Promise<void>): Promise<void> {
  await withDocument(async () => {
    const writes: string[] = [];
    const state: Rig['state'] = { exited: false, focused: 0 };
    const made = createSuggestedBar({
      exited: () => state.exited,
      write: async (data) => {
        if (state.fail) throw new Error(state.fail);
        writes.push(data);
      },
      focus: () => void state.focused++,
      layout: () => undefined,
    });
    const element = made.element as unknown as FakeElement;
    try {
      await body({ bar: made, writes, state, click: (index = 0) => element.byClass('command-button')[index]?.click(), said: () => element.byClass('command-notice')[0]?.textContent ?? '' });
    } finally {
      made.dispose();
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
      r.bar.show({ actions: [go], ready: true });
      r.click();
      r.click();
      await wait();
      assert.deepEqual(r.writes, ['продолжай', '\r']);
      assert.equal(r.state.focused, 1);
    }));

  it('за паузу сессия вышла или агент спросил - Enter не уходит, причина названа', () =>
    bar(async (r) => {
      r.bar.show({ actions: [go], ready: true });
      r.click();
      r.state.exited = true;
      await wait();
      assert.deepEqual(r.writes, ['продолжай']);
      assert.equal(r.said(), 'Да: сессия завершилась, Enter не отправлен');
      r.state.exited = false;
      r.click();
      r.bar.show({ actions: [], ready: false });
      await wait();
      assert.deepEqual(r.writes, ['продолжай', 'продолжай']);
      assert.equal(r.said(), 'Да: агент больше не ждёт реплики, Enter не отправлен');
    }));

  it('вышедшая сессия, отказ записи и подстановка: текст не уходит, причина названа', () =>
    bar(async (r) => {
      r.bar.show({ actions: [go, { label: 'Ветка', text: 'пуш {branch}' }], ready: true });
      r.click(1);
      assert.equal(r.said(), 'Ветка: подстановки в предложенных кнопках не раскрываются, текст не отправлен');
      r.state.fail = 'нет процесса';
      r.click();
      await wait();
      assert.equal(r.said(), 'Да: нет процесса');
      r.state.exited = true;
      r.click();
      assert.equal(r.said(), 'Да: сессия завершена, команда не отправлена');
      assert.deepEqual(r.writes, []);
    }));
});
