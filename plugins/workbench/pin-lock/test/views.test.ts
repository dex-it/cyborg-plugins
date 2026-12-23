// Виды живут в браузерном фрейме, а тест идёт в Node: DOM подменён минимумом, который трогают виды. Настоящий фрейм этими тестами не проверен.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { UiContext } from '@cyborg-harness/contracts';
import { mount as mountLock } from '../ui/lock.ts';
import { mount as mountMain } from '../ui/main.ts';

class FakeElement {
  id = '';
  value = '';
  textContent = '';
  hidden = false;
  type = '';
  children: FakeElement[] = [];
  #listeners = new Map<string, (event: unknown) => void>();
  setAttribute(): void {}
  focus(): void {}
  append(...nodes: FakeElement[]): void {
    this.children.push(...nodes);
  }
  replaceChildren(): void {
    this.children = [];
  }
  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.#listeners.set(type, listener);
  }
  fire(type: string, event: object = {}): void {
    this.#listeners.get(type)?.({ preventDefault: () => undefined, ...event });
  }
  find(id: string): FakeElement {
    const walk = (node: FakeElement): FakeElement | undefined => (node.id === id ? node : node.children.map(walk).find(Boolean));
    const found = walk(this);
    assert.ok(found, `нет элемента ${id}`);
    return found;
  }
}

Object.assign(globalThis, { document: { createElement: () => new FakeElement() } });

function context(answer: (command: string, args: unknown[]) => unknown) {
  const calls: unknown[][] = [];
  const ctx = {
    commands: {
      run: async (command: string, ...args: unknown[]) => {
        calls.push([command, ...args]);
        return answer(command, args);
      },
    },
    keys: { of: () => 'Ctrl+Shift+L' },
    onVisibilityChange: () => ({ dispose: () => undefined }),
  } as unknown as UiContext;
  return { ctx, calls };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('виды pin-lock', () => {
  it('экран замка: Enter и кнопка шлют PIN, поле очищается, видны исход и пауза', async () => {
    const root = new FakeElement();
    const { ctx, calls } = context((_command, [pin]) => (pin === '4821' ? { ok: true } : { ok: false, reason: 'wrong', retryInSeconds: 5 }));
    const view = mountLock(root as unknown as HTMLElement, ctx);
    const pin = root.find('pin');
    pin.value = '1111';
    pin.fire('keydown', { key: 'Enter' });
    await settle();
    assert.deepEqual([pin.value, root.find('status').textContent], ['', 'Неверный PIN. Следующая попытка через 5 с.']);
    pin.value = '4821';
    root.find('unlock').fire('click');
    await settle();
    assert.equal(root.find('status').textContent, 'Открыто');
    root.find('unlock').fire('click');
    assert.deepEqual(calls, [['pin-lock.unlock', '1111'], ['pin-lock.unlock', '4821']], 'пустой PIN не отправляется');
    view.dispose();
    assert.equal(root.children.length, 0);
  });

  it('область: без PIN - только задание; несовпадение не отправляется; после задания появляются смена, снятие и замок', async () => {
    const root = new FakeElement();
    let pinSet = false;
    const { ctx, calls } = context((command) => {
      if (command === 'pin-lock.status') return { pinSet, locked: false, retryInSeconds: 0 };
      pinSet = true;
      return { ok: true };
    });
    mountMain(root as unknown as HTMLElement, ctx);
    await settle();
    assert.deepEqual(['current', 'clear', 'lock'].map((id) => root.find(id).hidden), [true, true, true]);
    assert.equal(root.find('lock').textContent, 'Закрыть окно (Ctrl+Shift+L)');
    root.find('next').value = '4821';
    root.find('repeat').value = '4822';
    root.find('save').fire('click');
    assert.equal(root.find('status').textContent, 'Новые PIN не совпадают.');
    root.find('repeat').value = '4821';
    root.find('save').fire('click');
    await settle();
    await settle();
    assert.deepEqual(calls.filter(([command]) => command !== 'pin-lock.status'), [['pin-lock.set-pin', '4821', '']]);
    assert.equal(root.find('status').textContent, 'PIN сохранён.');
    assert.deepEqual(['current', 'clear', 'lock'].map((id) => root.find(id).hidden), [false, false, false]);
    assert.equal(root.find('save').textContent, 'Сменить PIN');
    assert.equal(root.find('next').value, '');
  });
});
