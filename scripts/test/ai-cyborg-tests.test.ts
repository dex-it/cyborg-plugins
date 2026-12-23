// V-02: таблица «тест ai-cyborg - где проверяется теперь» (parity/ai-cyborg-tests.json). Строка на каждый тест якоря: ни одна не теряется,
// названные файлы и тесты существуют, число проверок сверяется с кодом тестов, а всё невыполнимое объяснено.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { testBlocks, type TestBlock } from '../lib/test-asserts.ts';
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
  /** Где проверяется каждое утверждение: `файл::название теста` и сколько прежних утверждений в нём. */
  readonly at?: readonly { readonly test: string; readonly n: number; readonly shared?: string }[];
  /** Проверки вне этого репозитория: `репозиторий:файл::название теста`. */
  readonly outside?: readonly string[];
}

const table = JSON.parse(readFileSync(path.join(REPO_ROOT, 'parity', 'ai-cyborg-tests.json'), 'utf8')) as { anchor: string; tests: number; asserts: number; statuses: Record<string, string>; rows: Row[] };
const norm = (s: string): string => s.toLowerCase().replace(/\\/g, '').replace(/ё/g, 'е').replace(/[«»"'`.,:;()[\]]/g, ' ').replace(/\s+/g, ' ').trim();
const read = new Map<string, string>();
const text = (file: string): string => read.get(file) ?? read.set(file, norm(readFileSync(path.join(REPO_ROOT, file), 'utf8'))).get(file)!;
/** Расхождения, у которых нового способа проверки нет: скрипта запуска из исходников у приложения на ядре не существует. */
const NOTHING_TO_CHECK = new Set(['test/launcher.test.ts:23', 'test/launcher.test.ts:29', 'test/launcher.test.ts:37', 'test/launcher.test.ts:45', 'test/workspaces.test.ts:235']);
const where = (r: Row): string => `${r.file}:${String(r.line)} ${r.test}`;
const parsed = new Map<string, TestBlock[]>();
const blocks = (file: string): TestBlock[] => {
  if (!existsSync(path.join(REPO_ROOT, file))) return [];
  return parsed.get(file) ?? parsed.set(file, testBlocks(readFileSync(path.join(REPO_ROOT, file), 'utf8'))).get(file)!;
};
/** Число вызовов assert во всех тестах файла с этим названием (`файл::название`); undefined - такого теста нет. */
const calls = (ref: string): number | undefined => {
  const [file = '', ...rest] = ref.split('::');
  const found = blocks(file).filter((b) => b.name === rest.join('::'));
  return found.length ? found.reduce((n, b) => n + b.asserts, 0) : undefined;
};
/** Тест перенесённой под тем же именем строки: названия сравниваются без кавычек, знаков и регистра. */
const sameName = (r: Row): { ref: string; asserts: number } | undefined => {
  for (const file of r.to ?? []) {
    const block = blocks(file).find((b) => norm(b.name) === norm(r.test));
    if (block) return { ref: `${file}::${block.name}`, asserts: calls(`${file}::${block.name}`)! };
  }
  return undefined;
};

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
      if ((r.status === 'имя' || r.status === 'смысл') && !r.to?.length && !r.outside?.length) bad.push(`не сказано, где проверяется: ${where(r)}`);
      if (r.status === 'приложение и ядро' && !r.outside?.length) bad.push(`не названа проверка в приложении или ядре: ${where(r)}`);
      if ((r.status === 'расхождение' || r.status === 'пробел') && !r.note) bad.push(`нет причины: ${where(r)}`);
      if (r.status === 'расхождение' && r.asserts > 0 && !r.to?.length && !r.outside?.length && !r.at?.length && !NOTHING_TO_CHECK.has(`${r.file}:${String(r.line)}`)) bad.push(`не сказано, чем проверяется теперь: ${where(r)}`);
      for (const ref of r.outside ?? []) if (!/^(cyborg-harness|ai-cyborg):[^:]+::./.test(ref)) bad.push(`ссылка «${ref}»: ${where(r)}`);
    }
    assert.deepEqual(bad, []);
  });

  it('тест, перенесённый под тем же именем, на месте, и проверок в нём не меньше записанного и не меньше прежнего - или названа причина', () => {
    const bad: string[] = [];
    for (const r of table.rows.filter((x) => x.status === 'имя' && x.to?.length)) {
      const found = sameName(r);
      if (!found) bad.push(`в ${String(r.to?.[0])} нет теста: ${where(r)}`);
      else if (found.asserts < (r.now ?? 0)) bad.push(`в тесте вызовов assert ${String(found.asserts)}, в таблице ${String(r.now)}: ${where(r)}`);
      if ((r.now ?? 0) < r.asserts && !r.note) bad.push(`проверок стало меньше: ${where(r)}`);
    }
    assert.deepEqual(bad, []);
  });

  it('проверяемое под другим именем: каждое прежнее утверждение названо, и один вызов assert не засчитан дважды', () => {
    const bad: string[] = [];
    const used = new Map<string, number>();
    for (const r of table.rows.filter((x) => x.status === 'имя')) {
      const found = sameName(r);
      if (found) used.set(found.ref, (used.get(found.ref) ?? 0) + Math.min(r.asserts, found.asserts));
    }
    for (const r of table.rows) {
      for (const at of r.at ?? []) {
        const total = calls(at.test);
        if (total === undefined) {
          bad.push(`нет теста ${at.test}: ${where(r)}`);
          continue;
        }
        if (!r.to?.includes(at.test.split('::')[0]!)) bad.push(`файла ${at.test} нет в to: ${where(r)}`);
        if (at.shared !== undefined) continue;
        const claimed = (used.get(at.test) ?? 0) + at.n;
        used.set(at.test, claimed);
        if (claimed > total) bad.push(`в тесте вызовов assert ${String(total)}, засчитано ${String(claimed)}: ${at.test}: ${where(r)}`);
      }
      const named = (r.at ?? []).reduce((n, at) => n + at.n, 0);
      if (r.status === 'смысл' && named !== r.asserts) bad.push(`названо ${String(named)} утверждений из ${String(r.asserts)}: ${where(r)}`);
    }
    assert.deepEqual(bad, []);
  });

  it('перенесённых проверок не меньше, чем было', (t) => {
    const rows = table.rows.filter((r) => r.status === 'имя' || r.status === 'смысл');
    const was = rows.reduce((n, r) => n + r.asserts, 0);
    const now = rows.reduce((n, r) => n + (r.status === 'имя' ? (r.now ?? 0) : (r.at ?? []).reduce((m, at) => m + at.n, 0)), 0);
    t.diagnostic(`перенесено: утверждений было ${String(was)}, стало не меньше ${String(now)}`);
    assert.ok(now >= was);
  });
});
