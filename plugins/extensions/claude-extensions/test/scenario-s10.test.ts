// Сценарий S10 (test/parity/S10-plugin-install.json ai-cyborg): меню -> «Магазины», фильтр находит удалённый плагин, форма установки (область local по умолчанию),
// установка зовёт `claude plugin install <плагин>@<магазин> --scope local --json` без подтверждения чужих команд. Дополнительно по критерию M-19 - удаление.
// Ядро, claude-extensions и projects настоящие, claude подставной, DOM подменён.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FakeElement, until, withDocument } from './dom.ts';
import { openWindow, rig } from './kit.ts';

const rows = (root: FakeElement): FakeElement[] => root.find('ext-tree').findAll((e) => e.getAttribute('role') === 'treeitem');
const rowOf = (root: FakeElement, label: string): FakeElement | undefined => rows(root).find((r) => r.byClass('ext-label')[0]?.textContent === label);
const buttonOf = (row: FakeElement | undefined, label: string): FakeElement | undefined => row?.findAll((e) => e.tagName === 'BUTTON' && e.textContent === label)[0];

describe('S10: установка и удаление плагина Claude Code', () => {
  it('«Магазины» -> фильтр -> «Установить…» (local) -> «Готово»; «Установленные» -> «Удалить…» -> «Готово»', async () => {
    await using t = await rig();
    const { mount } = await import('../ui/extensions.ts');
    await withDocument(async () => {
      const opened = await openWindow(t, 'marketplaces');
      assert.equal(opened.data.tab, 'marketplaces');
      assert.deepEqual(opened.data.context, { repos: [t.repo], session: null });
      const root = new FakeElement('div');
      root.mounted = true;
      const view = mount(root as unknown as HTMLElement, opened.ctx);
      await until(() => rowOf(root, 'smoke-market'), 'магазин виден');

      const filter = root.find('ext-filter');
      filter.value = 'smk-remote';
      filter.fire('input');
      const install = await until(() => buttonOf(rowOf(root, 'smk-remote'), 'Установить…'), 'кнопка установки');
      install.click();
      assert.equal(root.find('ext-action').hidden, false);
      assert.match(root.find('ext-action-title').textContent, /smk-remote@smoke-market/);
      assert.equal(root.find('ext-action-scope').value, 'local');
      assert.equal(root.find('ext-action-dir').value, t.repo);
      assert.ok(!t.calls().some((c) => c.args.startsWith('plugin install')), 'без подтверждения формы ничего не ставится');
      root.find('ext-action-run').click();
      await until(() => /Готово: smk-remote@smoke-market/.test(root.find('ext-action-result').textContent), 'установка выполнена');
      assert.deepEqual(
        t.calls().filter((c) => c.args.startsWith('plugin install')),
        [{ cwd: t.repo, args: 'plugin install smk-remote@smoke-market --scope local --json' }],
      );

      // Удаление: вкладка «Установленные», плагин области user.
      filter.value = '';
      filter.fire('input');
      root.find('ext-tabs').fire('cy-select', { detail: { id: 'installed' } });
      const remove = await until(() => buttonOf(rowOf(root, 'smk-plugin'), 'Удалить…'), 'кнопка удаления');
      remove.click();
      assert.match(root.find('ext-action-title').textContent, /Удалить smk-plugin@smoke-market/);
      root.find('ext-action-run').click();
      await until(() => /Готово: smk-plugin@smoke-market/.test(root.find('ext-action-result').textContent), 'удаление выполнено');
      assert.ok(t.calls().some((c) => c.args === 'plugin uninstall smk-plugin@smoke-market --scope user --json'));
      assert.ok(t.calls().every((c) => !/(^| )(-y|--yes|--accept-command)( |$)/.test(c.args)));
      assert.equal(t.settings('project'), null);

      view.dispose();
      t.kernel.closeModal('claude-extensions', 'extensions', undefined);
      await opened.done;
    });
  });
});
