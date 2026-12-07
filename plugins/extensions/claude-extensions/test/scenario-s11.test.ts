// Сценарий S11 (test/parity/S11-hubs.json ai-cyborg): вкладка «Хабы», встроенные хабы, отключение и включение хаба, подключение магазина хаба зовёт
// `claude plugin marketplace add dex-it/ai-kit --scope local --json`. Дополнительно - свой хаб добавляется, читается с подставного сервера и удаляется.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FakeElement, until, withDocument } from './dom.ts';
import { openWindow, rig } from './kit.ts';

const rows = (root: FakeElement): FakeElement[] => root.find('ext-tree').findAll((e) => e.getAttribute('role') === 'treeitem');
const labels = (root: FakeElement): string[] => rows(root).map((r) => r.byClass('ext-label')[0]?.textContent ?? '');
const rowOf = (root: FakeElement, label: string): FakeElement | undefined => rows(root).find((r) => r.byClass('ext-label')[0]?.textContent === label);
const buttonOf = (root: FakeElement, row: string, label: string): FakeElement | undefined => rowOf(root, row)?.findAll((e) => e.tagName === 'BUTTON' && e.textContent === label)[0];

describe('S11: хаб - отключение и подключение магазина', () => {
  it('чтение, начатое до добавления хаба, не возвращает прежний список', async () => {
    await using t = await rig();
    const { mount } = await import('../ui/extensions.ts');
    await withDocument(async () => {
      const opened = await openWindow(t, 'marketplaces');
      const root = new FakeElement('div');
      root.mounted = true;
      let held: Promise<void> | undefined;
      let release = (): void => undefined;
      const run = opened.ctx.commands.run.bind(opened.ctx.commands);
      let loads = 0;
      const commands = {
        run: async (command: string, ...args: unknown[]) => {
          const reply = await run(command, ...args);
          if (command === 'claude-extensions.load') {
            await held;
            loads++;
          }
          return reply;
        },
      };
      const view = mount(root as unknown as HTMLElement, { ...opened.ctx, commands } as typeof opened.ctx);
      try {
        root.find('ext-tabs').fire('cy-select', { detail: { id: 'hubs' } });
        await until(() => loads === 1 && labels(root).includes('Anthropic'), 'встроенные хабы');
        held = new Promise((resolve) => (release = resolve));
        root.find('ext-refresh').click();
        root.find('ext-add-hub').click();
        root.find('ext-action-name').value = 'Команда';
        root.find('ext-action-source').value = 'https://hubs.example.com/h.json';
        root.find('ext-action-run').click();
        await until(() => root.find('ext-action-result').textContent === 'Хаб добавлен', 'добавлен');
        release();
        await until(() => loads === 2 && labels(root).includes('Команда'), 'хаб остался после чтения');
      } finally {
        view.dispose();
        t.kernel.closeModal('claude-extensions', 'extensions', undefined);
        await opened.done;
      }
    });
  });

  it('«Хабы» -> отключить и включить Anthropic -> подключить магазин DEX -> свой хаб', async () => {
    const fetch = (async () => new Response(JSON.stringify({ marketplaces: [{ name: 'team', source: { source: 'github', repo: 'o/team' } }] }))) as unknown as typeof globalThis.fetch;
    await using t = await rig({ hubHosts: ['hubs.example.com'], os: { fetch } });
    const { mount } = await import('../ui/extensions.ts');
    await withDocument(async () => {
      const opened = await openWindow(t, 'marketplaces');
      const root = new FakeElement('div');
      root.mounted = true;
      const view = mount(root as unknown as HTMLElement, opened.ctx);
      try {
        root.find('ext-tabs').fire('cy-select', { detail: { id: 'hubs' } });
        await until(() => ['Anthropic', 'claude-plugins-official', 'dex-claude-marketplace'].every((l) => labels(root).includes(l)), 'встроенные хабы');
        assert.equal(root.find('ext-views').hidden, true);
        (await until(() => buttonOf(root, 'Anthropic', 'Отключить'), 'отключить')).click();
        await until(() => !labels(root).includes('claude-community'), 'магазины Anthropic скрыты');
        (await until(() => buttonOf(root, 'Anthropic', 'Подключить'), 'включить')).click();
        await until(() => labels(root).includes('claude-community'), 'магазины Anthropic вернулись');
        (await until(() => buttonOf(root, 'dex-claude-marketplace', 'Подключить…'), 'подключить DEX')).click();
        assert.equal(root.find('ext-action').hidden, false);
        assert.equal(root.find('ext-action-source').value, 'dex-it/ai-kit');
        root.find('ext-action-run').click();
        await until(() => root.find('ext-action-result').textContent === 'Магазин подключён', 'подключён');
        assert.ok(t.calls().some((c) => c.args === 'plugin marketplace add dex-it/ai-kit --scope local --json' && c.cwd === t.repo));

        root.find('ext-add-hub').click();
        root.find('ext-action-name').value = 'Команда';
        root.find('ext-action-source').value = 'http://hubs.example.com/h.json';
        root.find('ext-action-run').click();
        await until(() => root.find('ext-action-result').textContent === 'Хаб берётся только по https', 'отказ');
        root.find('ext-action-source').value = 'https://hubs.example.com/h.json';
        root.find('ext-action-source').fire('keydown', { key: 'Enter' });
        await until(() => labels(root).includes('team'), 'свой хаб прочитан');
        assert.equal(root.find('ext-action-result').textContent, 'Хаб добавлен');
        (await until(() => buttonOf(root, 'Команда', 'Удалить…'), 'удалить')).click();
        assert.match(root.find('ext-action-title').textContent, /Удалить хаб Команда/);
        root.find('ext-action-run').click();
        await until(() => !labels(root).includes('Команда'), 'удалён');
        assert.equal(root.find('ext-action-result').textContent, 'Хаб удалён');

        // Статистика вызовов видна у установленного: личный скилл без вызовов так и назван.
        root.find('ext-tabs').fire('cy-select', { detail: { id: 'installed' } });
        await until(() => root.byClass('ext-usage').some((e) => e.textContent === 'не вызывался'), 'счёт');
      } finally {
        view.dispose();
        t.kernel.closeModal('claude-extensions', 'extensions', undefined);
        await opened.done;
      }
    });
  });
});
