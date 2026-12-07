// V-02: таблица «тест ai-cyborg - где проверяется теперь» (parity/ai-cyborg-tests.json). Строка на каждый тест якоря: ни одна не теряется,
// названные файлы существуют, тест, перенесённый под тем же именем, на месте, а всё остальное объяснено.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { REPO_ROOT } from '../lib/util.ts';

interface Row {
  readonly file: string;
  readonly line: number;
  readonly test: string;
  readonly asserts: number;
  readonly status: string;
  readonly to?: readonly string[];
  readonly now?: number;
  readonly note?: string;
}

const table = JSON.parse(readFileSync(path.join(REPO_ROOT, 'parity', 'ai-cyborg-tests.json'), 'utf8')) as { anchor: string; tests: number; asserts: number; statuses: Record<string, string>; rows: Row[] };
const norm = (s: string): string => s.toLowerCase().replace(/\\/g, '').replace(/ё/g, 'е').replace(/[«»"'`.,:;()[\]]/g, ' ').replace(/\s+/g, ' ').trim();
const read = new Map<string, string>();
const text = (file: string): string => read.get(file) ?? read.set(file, norm(readFileSync(path.join(REPO_ROOT, file), 'utf8'))).get(file)!;
const where = (r: Row): string => `${r.file}:${String(r.line)} ${r.test}`;

describe('тесты ai-cyborg: перенос с сохранением утверждений', () => {
  it('в таблице все тесты якоря и все их утверждения: строки не пропадают', (t) => {
    assert.equal(table.anchor, '6fd308f');
    assert.equal(table.rows.length, 1307);
    assert.equal(table.rows.reduce((n, r) => n + r.asserts, 0), 3741);
    assert.deepEqual([table.tests, table.asserts], [1307, 3741]);
    assert.equal(new Set(table.rows.map((r) => `${r.file}:${String(r.line)}:${r.test}`)).size, table.rows.length, 'повторов нет');
    for (const status of Object.keys(table.statuses)) {
      const rows = table.rows.filter((r) => r.status === status);
      t.diagnostic(`${status}: тестов ${String(rows.length)}, утверждений ${String(rows.reduce((n, r) => n + r.asserts, 0))}`);
    }
  });

  it('статус известен, названные файлы существуют, у перенесённого они названы, у остального есть причина', () => {
    const bad: string[] = [];
    for (const r of table.rows) {
      if (table.statuses[r.status] === undefined) bad.push(`статус «${r.status}»: ${where(r)}`);
      for (const file of r.to ?? []) if (!existsSync(path.join(REPO_ROOT, file))) bad.push(`нет файла ${file}: ${where(r)}`);
      if ((r.status === 'имя' || r.status === 'смысл') && !r.to?.length) bad.push(`не сказано, где проверяется: ${where(r)}`);
      if (r.status !== 'имя' && r.status !== 'смысл' && !r.note) bad.push(`нет причины: ${where(r)}`);
    }
    assert.deepEqual(bad, []);
  });

  it('тест, перенесённый под тем же именем, на месте, и проверок в нём не меньше - или названа причина', () => {
    const bad: string[] = [];
    for (const r of table.rows.filter((x) => x.status === 'имя')) {
      const file = r.to?.[0] ?? '';
      if (existsSync(path.join(REPO_ROOT, file)) && !text(file).includes(norm(r.test))) bad.push(`в ${file} нет теста: ${where(r)}`);
      if ((r.now ?? 0) < r.asserts && !r.note) bad.push(`проверок стало меньше: ${where(r)}`);
    }
    assert.deepEqual(bad, []);
  });

  it('перенесённых под тем же именем проверок не меньше, чем было', () => {
    const rows = table.rows.filter((r) => r.status === 'имя');
    assert.ok(rows.reduce((n, r) => n + (r.now ?? 0), 0) >= rows.reduce((n, r) => n + r.asserts, 0));
  });
});
