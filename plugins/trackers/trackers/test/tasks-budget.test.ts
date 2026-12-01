// NFR-1004: время загрузки списка задач. В ai-cyborg предел судился на Upcore по реальной сети (0,8 с при прогретой проверке входа, медиана из 5). Здесь проверяется та часть, что принадлежит
// плагину: три источника по 30 задач на подставных gh и glab при прогретой проверке входа укладываются в тот же предел, а проверка входа второй выборкой не повторяется.
// Числа печатаются в вывод. Мягкий режим по умолчанию (шум общего прогона), `CYBORG_BUDGET=strict` - предел 0,8 с на тихой машине:
//   cd plugins/trackers/trackers && CYBORG_BUDGET=strict node --test test/tasks-budget.test.ts

import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { describe, it } from 'node:test';
import { calls, repo, rig } from './kit.ts';

const STRICT = process.env.CYBORG_BUDGET === 'strict';
const LIMIT_MS = STRICT ? 800 : 3000;
const median = (values: readonly number[]): number => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? NaN;

describe('NFR-1004: время загрузки панели задач', () => {
  it(`три источника по 30 задач, вход проверен: медиана из 5 не больше ${LIMIT_MS} мс; проверка входа не повторяется`, async () => {
    using a = repo({ remote: 'git@github.com:acme/a.git' });
    using b = repo({ remote: 'git@github.com:acme/b.git' });
    using c = repo({ remote: 'git@gitlab.example.com:grp/c.git' });
    await using t = await rig({ tools: { gh: { items: 30 }, glab: { items: 30 } }, projects: [{ id: 'p1', repos: [a.dir, b.dir, c.dir], trackers: { github: true, gitlab: true } }] });
    const list = (): Promise<{ tasks: unknown[] }> => t.own('trackers.tasks.list', 'p1', true, [], false) as Promise<{ tasks: unknown[] }>;
    assert.equal((await list()).tasks.length, 90, 'прогрев: вход проверен');
    const authCalls = (): number => calls(t.box, 'gh').filter((l) => l.includes('user --jq')).length + calls(t.box, 'glab').filter((l) => l.startsWith('auth status')).length;
    const before = authCalls();
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      assert.equal((await list()).tasks.length, 90);
      times.push(performance.now() - start);
    }
    console.log(`NFR-1004: медиана ${median(times).toFixed(0)} мс из ${times.map((x) => x.toFixed(0)).join(', ')} (предел ${LIMIT_MS} мс, режим ${STRICT ? 'строгий' : 'мягкий'})`);
    assert.equal(authCalls(), before, 'проверка входа при прогретом результате не повторяется (FR-1019)');
    assert.ok(median(times) <= LIMIT_MS, `медиана ${median(times).toFixed(0)} мс больше ${LIMIT_MS}`);
    t.clean();
  });
});
