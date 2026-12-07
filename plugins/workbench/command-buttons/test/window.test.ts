// Окно «Кнопки» в jsdom поверх настоящих команд плагина: отказ записи не закрывает окно и виден, несохранённая правка спрашивает (поведение окна ai-cyborg).

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import type { UiContext } from '@cyborg-harness/contracts';
import { mountButtons } from '../ui/window.ts';
import { rig, until } from './kit.ts';

type Rig = Awaited<ReturnType<typeof rig>>;

async function withWindow(t: Rig, body: (w: { doc: Document; closed: unknown[]; asked: string[]; answer: { value: boolean }; byId: (id: string) => HTMLElement }) => Promise<void>, request: object = {}): Promise<void> {
  const dom = new JSDOM('<!doctype html><body></body>');
  const { window } = dom;
  // jsdom не умеет showModal и close.
  Object.assign(window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
      this.dispatchEvent(new window.Event('close'));
    },
  });
  const before = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: window.document, window });
  const closed: unknown[] = [];
  const asked: string[] = [];
  const answer = { value: false };
  const ctx = {
    commands: {
      run: async (command: string, ...args: unknown[]) => {
        if (command !== 'command-buttons.confirm') return t.kernel.runOwn('command-buttons', command, ...args);
        asked.push(String(args[0]));
        return answer.value;
      },
    },
    modal: { data: { mac: false, request, fresh: [] }, close: async (result: unknown) => void closed.push(result) },
    channel: { post: async () => undefined, onMessage: () => ({ dispose: () => undefined }) },
  } as unknown as UiContext;
  const root = window.document.body;
  const view = mountButtons(root, ctx);
  try {
    await until('окно открылось', () => (root.querySelector('dialog') as HTMLDialogElement | null)?.open === true);
    await body({ doc: window.document, closed, asked, answer, byId: (id) => window.document.getElementById(id)! });
  } finally {
    view.dispose();
    Object.assign(globalThis, before);
    window.close();
  }
}

describe('окно «Кнопки»', () => {
  it('показывает кнопки набора; отказ записи не закрывает окно и виден; с несохранённой правкой «Закрыть» спрашивает', async () => {
    await using t = await rig({ commands: [{ label: 'Сливай', text: 'сливай', submit: true }] });
    await withWindow(t, async ({ doc, closed, asked, answer, byId }) => {
      await until('общий слой', () => (byId('buttons-list').textContent ?? '').includes('Сливай'));
      const row = [...byId('buttons-list').querySelectorAll<HTMLElement>('*')].find((n) => n.children.length === 0 && n.textContent === 'Сливай')!;
      row.click();
      const text = await (async () => {
        await until('форма', () => byId('buttons-form').querySelector('textarea, input') !== null);
        return [...byId('buttons-form').querySelectorAll<HTMLInputElement>('textarea, input')].find((f) => f.value === 'сливай')!;
      })();
      text.value = '';
      text.dispatchEvent(new window.Event('change', { bubbles: true }));
      await until('главная часть знает о правке', () => t.kernel.unsaved.length === 1);

      byId('buttons-save').click();
      await until('отказ виден', () => !byId('buttons-error').hidden && (byId('buttons-error').textContent ?? '') !== '');
      assert.equal((doc.querySelector('dialog') as HTMLDialogElement).open, true);
      assert.deepEqual(closed, []);
      assert.deepEqual(JSON.parse(await readFile(path.join(t.dataDir, 'commands.json'), 'utf8')), [{ label: 'Сливай', text: 'сливай', submit: true }]);

      byId('buttons-cancel').click();
      await until('вопрос', () => asked.length === 1);
      assert.equal(asked[0], 'Закрыть без сохранения?');
      assert.equal((doc.querySelector('dialog') as HTMLDialogElement).open, true);
      answer.value = true;
      byId('buttons-cancel').click();
      await until('окно закрыто', () => closed.length === 1);
      await until('правки нет', () => t.kernel.unsaved.length === 0);
    });
  });

  it('удачная запись закрывает окно без вопроса, полоса обновляется', async () => {
    await using t = await rig({ commands: [{ label: 'Сливай', text: 'сливай', submit: true }] });
    await withWindow(t, async ({ closed, asked, byId }) => {
      await until('общий слой', () => (byId('buttons-list').textContent ?? '').includes('Сливай'));
      [...byId('buttons-list').querySelectorAll<HTMLElement>('*')].find((n) => n.children.length === 0 && n.textContent === 'Сливай')!.click();
      await until('форма', () => [...byId('buttons-form').querySelectorAll<HTMLInputElement>('textarea, input')].some((f) => f.value === 'сливай'));
      const text = [...byId('buttons-form').querySelectorAll<HTMLInputElement>('textarea, input')].find((f) => f.value === 'сливай')!;
      text.value = 'сливай в main';
      text.dispatchEvent(new window.Event('change', { bubbles: true }));
      byId('buttons-save').click();
      await until('окно закрыто', () => closed.length === 1);
      assert.deepEqual(asked, []);
      await until('полоса обновилась', async () => (await t.bar.state('s1')).items.some((i) => i.title.includes('сливай в main')));
    });
  });

  it('без проекта слой «Проект» недоступен, открыт слой «Все проекты»', async () => {
    await using t = await rig();
    await withWindow(t, async ({ byId }) => {
      await until('слои', () => byId('buttons-layer-global').getAttribute('aria-pressed') === 'true');
      assert.equal((byId('buttons-layer-workspace') as HTMLButtonElement).disabled, true);
    });
  });

  it('«Сохранить как кнопку…» (FR-12011): форма новой кнопки с полями предложения; файл меняется только по «Сохранить», сочетания нет', async () => {
    await using t = await rig();
    const draft = { label: 'Пуш', text: 'пуш {branch}', submit: true, description: 'в origin' };
    await withWindow(
      t,
      async ({ closed, byId }) => {
        const values = () => [...byId('buttons-form').querySelectorAll<HTMLInputElement>('textarea, input')].map((f) => (f.type === 'checkbox' ? String(f.checked) : f.value));
        await until('форма новой кнопки', () => values().includes('пуш {branch}'));
        for (const value of ['Пуш', 'пуш {branch}', 'в origin', 'true']) assert.ok(values().includes(value), value);
        await assert.rejects(readFile(path.join(t.dataDir, 'commands.json'), 'utf8'), 'до «Сохранить» файла нет');
        byId('buttons-compose-create').click();
        byId('buttons-save').click();
        await until('окно закрыто', () => closed.length === 1);
        const written = JSON.parse(await readFile(path.join(t.dataDir, 'commands.json'), 'utf8')) as object[];
        assert.deepEqual(written, [{ label: 'Пуш', text: 'пуш {branch}', submit: true, description: 'в origin' }]);
        await until('кнопка на полосе', async () => (await t.bar.state('s1')).items.some((i) => i.label === 'Пуш'));
      },
      { layer: 'global', place: 'bar', draft },
    );
  });
});
