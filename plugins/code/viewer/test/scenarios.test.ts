// Сценарий S12 (смена ветки в дереве) со стороны просмотра: открытый изменённый файл после смены ветки сравнивается с HEAD новой ветки, а правка рабочего дерева остаётся.
// Ядро, `viewer`, `git`, `projects` настоящие; ветку меняет настоящий `git switch` через контракт `cyborg.git`; DOM и Monaco подменены.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Remote } from '@cyborg-harness/contracts';
import type { GitV11 } from '@cyborg-plugins/contracts';
import { until as untilDom } from './dom.ts';
import { mounted, repo, rig } from './kit.ts';

describe('сценарий S12: просмотр после смены ветки', () => {
  it('файл с правкой в рабочем дереве: до смены сравнение с HEAD main, после - с HEAD feature; правка остаётся', async () => {
    using r = repo();
    await using t = await rig();
    const tracked = r.write('a.txt', 'main\n');
    const shared = r.write('b.txt', 'общий\n');
    r.git('add', '.');
    r.git('commit', '-m', 'main');
    r.git('branch', 'feature');
    r.git('switch', 'feature');
    r.write('a.txt', 'feature\n');
    r.git('commit', '-am', 'feature');
    r.git('switch', 'main');
    // Правка в b.txt лежит в рабочем дереве и одинакова для обеих веток: git переносит её при смене ветки.
    r.write('b.txt', 'моя правка\n');
    await t.setProject([r.dir]);
    await mounted(t, async (m) => {
      const doc = await m.open(shared);
      await untilDom(() => m.code.made[0]?.shown, 'до смены');
      assert.deepEqual(m.code.made[0]?.shown, { content: 'моя правка\n', head: 'общий\n' });
      const git = t.reader.ctx().contracts.get('cyborg.git', 1) as Remote<GitV11> | undefined;
      assert.ok(git && typeof git.switch === 'function', 'поставщик git 1.1 есть');
      assert.deepEqual(await git.switch(r.dir, 'feature'), {});
      // Тот же файл другой вкладкой (a.txt) читается в новой ветке; вкладка b.txt при показе перечитывается и сравнивается с HEAD новой ветки.
      await m.open(tracked);
      await untilDom(() => m.code.made[1]?.shown, 'a.txt в feature');
      assert.deepEqual(m.code.made[1]?.shown, { content: 'feature\n', head: 'feature\n' });
      m.tabs.fire('cy-select', { detail: { id: doc } });
      await untilDom(() => (m.code.made[0]?.shows.length ?? 0) >= 2, 'b.txt перечитан');
      assert.deepEqual(m.code.made[0]?.shown, { content: 'моя правка\n', head: 'общий\n' }, 'правка осталась, HEAD той ветки');
    });
    t.clean();
  });
});
