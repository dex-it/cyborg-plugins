// Проигрыватель записей без ядра: сравнение и allowlist, выбор записей по номеру (порт test/parity-select.test.ts ai-cyborg), состав каталога записей,
// соответствие эталона записям ai-cyborg и отсутствие секретов. Сами сценарии играет `npm run parity:play`.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { FAKE_BIN } from '@cyborg-plugins/fixtures';
import { checkAllowlist, compare, unused, type Allow } from '../player/compare.ts';
import { readExpected, readRecords, selectRecords } from '../player/records.ts';
import { fromSource, type Source } from '../player/source.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const PLAY = path.join(ROOT, 'player', 'play.ts');
const records = readRecords(ROOT);

const entry = (field: string, got: unknown, scenario = 'S01'): Allow => ({ scenario, field, got, reason: 'причина', decision: 'https://example.com/decision' });
const run = (expected: Record<string, unknown>, actual: Record<string, unknown>, allow: Allow[]) => {
  const used = new Set<string>();
  const result = compare('S01', expected, actual, allow, used);
  return { ...result, unused: unused(allow, ['S01'], used) };
};

test('расхождение без записи allowlist - отказ, с записью - нет', () => {
  assert.equal(run({ a: { b: 1 } }, { a: { b: 2 } }, []).failures.length, 1);
  const allowed = run({ a: { b: 1 } }, { a: { b: 2 } }, [entry('a.b', 2)]);
  assert.deepEqual([allowed.failures, allowed.allowed, allowed.unused], [[], ['a.b'], []]);
});

test('расхождение, ставшее другим, запись не покрывает', () => {
  assert.equal(run({ a: 1 }, { a: 3 }, [entry('a', 2)]).failures.length, 1);
});

test('лишнее и пропавшее поле - расхождения', () => {
  assert.equal(run({}, { a: 1 }, []).failures.length, 1);
  assert.equal(run({ a: 1 }, {}, []).failures.length, 1);
});

test('запись allowlist без расхождения роняет проверку', () => {
  assert.equal(run({ a: 1 }, { a: 1 }, [entry('a', 2)]).unused.length, 1);
});

test('запись allowlist неиграемого прогоном сценария неиспользуемой не считается', () => {
  assert.deepEqual(unused([entry('a', 2, 'S02')], ['S01'], new Set()), []);
});

test('allowlist без причины, без ссылки, с чужим сценарием, повтором или лишним ключом не принимается', () => {
  const good = entry('a', 1);
  assert.deepEqual(checkAllowlist([good], ['S01']).problems, []);
  for (const bad of [{ ...good, reason: ' ' }, { ...good, decision: 'решили' }, { ...good, scenario: 'S99' }, { ...good, extra: 1 }]) {
    assert.equal(checkAllowlist([bad], ['S01']).problems.length, 1, JSON.stringify(bad));
  }
  assert.equal(checkAllowlist([good, good], ['S01']).problems.length, 1);
});

// Выбор по номеру: каталог из отложенных записей, чтобы прогон не поднимал ядро.
const temp = mkdtempSync(path.join(tmpdir(), 'cyborg-parity-select-'));
after(() => rmSync(temp, { recursive: true, force: true }));
for (const [id, name] of [['S01', 'S01-a'], ['S02', 'S02-b'], ['S10', 'S10-c']] as const) {
  mkdirSync(path.join(temp, name));
  writeFileSync(path.join(temp, name, 'manifest.json'), JSON.stringify({ format: 1, id, title: name, about: '', status: 'deferred', baseline: 'new', claudeCode: null, waits: ['x'] }));
}
const play = (...args: string[]) => {
  const done = spawnSync(process.execPath, [PLAY, '--dir', temp, ...args], { encoding: 'utf8' });
  return { status: done.status, out: done.stdout + done.stderr };
};

test('S1 выбирает запись S01, а не S10', () => {
  const { out } = play('S1');
  assert.match(out, /S01 /);
  assert.doesNotMatch(out, /S10 /);
  assert.doesNotMatch(out, /S02 /);
});

test('S10 выбирает только S10', () => {
  const { out } = play('S10');
  assert.match(out, /S10 /);
  assert.doesNotMatch(out, /S01 /);
});

test('номер без записи - ошибка с кодом 1, а не зелёный прогон из нуля записей', () => {
  const { status, out } = play('S99');
  assert.equal(status, 1);
  assert.match(out, /S99/);
  assert.doesNotMatch(out, /все 0/);
});

test('без номеров играются все записи', () => {
  const { status, out } = play();
  assert.equal(status, 0, out);
  for (const id of ['S01', 'S02', 'S10']) assert.match(out, new RegExp(`${id} `));
  assert.equal(selectRecords(readRecords(temp), []).records.length, 3);
});

test('в каталоге записи S01..S22, по одной на номер, и manifest.json полон', () => {
  assert.deepEqual(records.map((r) => r.manifest.id), Array.from({ length: 22 }, (_, i) => `S${String(i + 1).padStart(2, '0')}`));
  for (const { dir, name, manifest } of records) {
    assert.ok(name.startsWith(`${manifest.id}-`), name);
    assert.equal(manifest.format, 1, name);
    if (manifest.status === 'deferred') assert.ok(manifest.waits?.length, `${name}: чего ждёт`);
    if (manifest.status === 'withdrawn') assert.match(manifest.decision ?? '', /^https:/, name);
    if (manifest.status !== 'played') continue;
    assert.ok(manifest.claudeCode, `${name}: версия Claude Code записи`);
    const files = manifest.baseline === 'ai-cyborg' ? ['scenario.ts', 'expect.json', 'cli.json', 'events.jsonl', 'output.txt'] : ['scenario.ts', 'expect.json'];
    for (const file of files) assert.ok(existsSync(path.join(dir, file)), `${name}/${file}`);
  }
});

test('версия Claude Code записи - та, которой отвечает подставной claude', () => {
  const fake = path.join(FAKE_BIN, 'claude');
  const version = execFileSync(fake, ['--version'], { encoding: 'utf8' }).split(' ')[0];
  for (const { name, manifest } of records) if (manifest.status === 'played') assert.equal(manifest.claudeCode, version, name);
});

// Поля эталона, которых у записи ai-cyborg не было: названы поимённо, чтобы новое не появлялось молча.
const ADDED: Record<string, string[]> = { S02: ['файлы worktree видны'], S03: ['без фокуса'], S05: ['файл журнала'], S09: ['подсветка', 'открыт a.txt'], S12: ['ветка репозитория'] };

test('эталон перенесённой записи равен переводу записи ai-cyborg', () => {
  for (const record of records) {
    const { dir, name, manifest } = record;
    if (manifest.status !== 'played' || manifest.baseline !== 'ai-cyborg') continue;
    const source = JSON.parse(readFileSync(path.join(dir, 'source.json'), 'utf8')) as Source;
    const translated = fromSource(source) as unknown as Record<string, unknown>;
    const expected = readExpected(record) as Record<string, unknown>;
    for (const [field, value] of Object.entries(translated)) assert.deepEqual(expected[field], value, `${name}: ${field}`);
    const added = Object.keys(expected).filter((field) => !(field in translated) && !['output', 'hooks', 'journal'].includes(field));
    assert.deepEqual(added, ADDED[manifest.id] ?? [], name);
    assert.deepEqual(expected.journal, [], `${name}: отказы ядра в эталоне не записывают, им место в allowlist`);
  }
});

const SECRET = /sk-ant-|gh[pousr]_[A-Za-z0-9]{16}|github_pat_|glpat-|xox[abpr]-|AKIA[0-9A-Z]{16}|Bearer [A-Za-z0-9._-]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|\/Users\/[A-Za-z]|\/home\/[a-z]|\/var\/folders\//;

test('в записях нет секретов и путей машины', () => {
  const files = records.flatMap((r) => readdirSync(r.dir).filter((f) => f !== 'scenario.ts').map((f) => path.join(r.dir, f)));
  for (const file of [...files, path.join(ROOT, 'allowlist.json')]) assert.doesNotMatch(readFileSync(file, 'utf8'), SECRET, file);
});
