import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readCounts, reportTable } from '../lib/test-report.ts';

describe('сводная таблица тестов плагинов', () => {
  it('читает итоги node --test и складывает несколько прогонов; строка теста с тем же словом не считается', () => {
    const output = '✔ tests 5 раз\nℹ tests 3\nℹ pass 2\nℹ fail 1\nℹ skipped 0\n# tests 4\n# pass 3\n# fail 0\n# skipped 1\n';
    assert.deepEqual(readCounts(output), { tests: 7, pass: 5, fail: 1, skipped: 1 });
  });

  it('строка на плагин и итог; красный плагин делает красным итог', () => {
    const table = reportTable([
      { plugin: 'a', counts: { tests: 2, pass: 2, fail: 0, skipped: 0 }, ok: true },
      { plugin: 'b', counts: null, ok: true },
      { plugin: 'c', counts: { tests: 1, pass: 0, fail: 1, skipped: 0 }, ok: false },
    ]);
    assert.deepEqual(table.split('\n').slice(2), ['| a | 2 | 2 | 0 | 0 | зелёный |', '| b | - | - | - | - | тестов нет |', '| c | 1 | 0 | 1 | 0 | красный |', '| Всего | 3 | 2 | 1 | 0 | красный |']);
  });
});
