// Перенос test/git-search.test.ts ai-cyborg: `gitGrep` и `gitDiffSearch` теперь идут командами `search.text` и `search.changes` поверх настоящих `search`, `git` (`cyborg.git` 1.2) и `projects`;
// `parseDiff` и сам запуск git вынесены в плагин `git` (его тест - plugins/code/git/test/git-search.test.ts); `matchLines`, `validateSearchRequest` и `SearchRunner` - те же функции плагина.
// Утверждения те же; отличия названы в комментариях «было / стало». Новое: отмена запроса убивает процесс git (нет сирот), выражение не вешает поиск, чужой корень отклоняется.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { validateSearchRequest } from '../args.ts';
import { matchLines } from '../lines.ts';
import type { SearchOptions, SearchRequest } from '../pattern.ts';
import type { LinesReply } from '../protocol.ts';
import { SearchRunner } from '../runner.ts';
import { alive, openSearch, repo, rig, until, type Rig } from './kit.ts';

const plain: SearchOptions = { regex: false, caseSensitive: false, wholeWord: false };
const req = (root: string, query: string, options: Partial<SearchOptions> = {}): SearchRequest => ({ root, query, options: { ...plain, ...options } });
const BASE = { 'a.txt': 'alpha\nbeta needle\ngamma\n', 'sub/b.ts': 'export const Needle = 1;\nconst other = 2;\n', '.gitignore': 'ignored.txt\n' };
const where = (hits: readonly { rel: string; line: number }[]) => hits.map((h) => `${h.rel}:${String(h.line)}`).toSorted();

interface Session {
  text(request: SearchRequest): Promise<LinesReply>;
  changes(request: SearchRequest): Promise<LinesReply>;
  close(): Promise<void>;
}

/** Окно поиска открыто (меню), запросы идут командами вида с его билетом; закрытие окна - выбор не сделан. */
async function session(t: Rig, mode: 'text' | 'changes' = 'text'): Promise<Session> {
  const o = await openSearch(t, mode);
  return {
    text: (request) => t.kernel.runOwn('search', 'search.text', o.data.ticket, request) as Promise<LinesReply>,
    changes: (request) => t.kernel.runOwn('search', 'search.changes', o.data.ticket, request) as Promise<LinesReply>,
    close: async () => {
      t.kernel.closeModal('search', 'search', undefined);
      await o.done;
    },
  };
}

describe('gitGrep (search.text)', () => {
  it('подстрока без учёта регистра: отслеживаемые и новые файлы, игнорируемые и двоичные мимо', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('new.txt', 'a new NEEDLE here\n');
    r.write('ignored.txt', 'needle\n');
    r.write('bin.dat', Buffer.from('needle\0binary'));
    const s = await session(t);
    const reply = await s.text(req(r.dir, 'needle'));
    assert.equal(reply.error, undefined);
    assert.deepEqual(where(reply.hits), ['a.txt:2', 'new.txt:1', 'sub/b.ts:1']);
    const hit = reply.hits.find((h) => h.rel === 'a.txt');
    assert.equal(hit?.text, 'beta needle');
    assert.deepEqual(hit?.range, { start: 5, end: 11 });
    assert.equal(reply.truncated, false);
    await s.close();
    t.clean();
  });

  it('с учётом регистра и целое слово', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    const s = await session(t);
    assert.deepEqual(where((await s.text(req(r.dir, 'needle', { caseSensitive: true }))).hits), ['a.txt:2']);
    r.write('w.txt', 'needles\nthe needle.\n');
    assert.deepEqual(where((await s.text(req(r.dir, 'needle', { wholeWord: true }))).hits), ['a.txt:2', 'sub/b.ts:1', 'w.txt:2']);
    await s.close();
  });

  it('регулярное выражение PCRE: \\b, \\d, границы совпадения', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('n.txt', 'item 42 and item 7\n');
    const s = await session(t);
    const reply = await s.text(req(r.dir, '\\bitem \\d+', { regex: true }));
    assert.deepEqual(where(reply.hits), ['n.txt:1']);
    assert.deepEqual(reply.hits[0]?.range, { start: 0, end: 7 });
    await s.close();
  });

  it('негодное выражение - причина, а не исключение', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    const s = await session(t);
    const reply = await s.text(req(r.dir, '(', { regex: true }));
    assert.deepEqual(reply.hits, []);
    assert.match(reply.error ?? '', /^Выражение не разобрано: /);
    await s.close();
  });

  it('запрос, начинающийся с дефиса, - запрос, а не флаг git', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('flags.txt', 'run with --help now\n');
    const s = await session(t);
    assert.deepEqual(where((await s.text(req(r.dir, '--help'))).hits), ['flags.txt:1']);
    assert.deepEqual(where((await s.text(req(r.dir, '-n'))).hits), []);
    await s.close();
  });

  it('вне git: каталог целиком', async () => {
    await using t = await rig();
    const dir = path.join(t.plain, 'nogit');
    writeFileSync(path.join(t.plain, 'readme-outside.txt'), 'find me\n');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(path.join(dir, 'x'), { recursive: true });
    writeFileSync(path.join(dir, 'x', 'y.txt'), 'find me\n');
    const o = await openSearch(t, 'text');
    // Корни окна - репозитории проекта и каталог набора (он не репозиторий): ищем в нём, подкаталог nogit отдельным корнем не нужен.
    const reply = (await t.kernel.runOwn('search', 'search.text', o.data.ticket, req(t.plain, 'find me'))) as LinesReply;
    assert.equal(reply.error, undefined);
    assert.deepEqual(where(reply.hits).filter((h) => h.startsWith('nogit/') || h.startsWith('readme-outside')), ['nogit/x/y.txt:1', 'readme-outside.txt:1']);
    t.kernel.closeModal('search', 'search', undefined);
    await o.done;
  });

  it('больше предела: первые 500 и признак обрезки', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('many.txt', Array.from({ length: 620 }, (_, i) => `line ${String(i)} marker`).join('\n') + '\n');
    const s = await session(t);
    const reply = await s.text(req(r.dir, 'marker'));
    assert.equal(reply.hits.length, 500);
    assert.equal(reply.truncated, true);
    await s.close();
  });

  it('длинная строка обрезана, отступ убран, подсветка сдвинута вместе с текстом', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('long.txt', `      ${'x'.repeat(2000)} needle\n    indented needle\n`);
    const s = await session(t);
    const reply = await s.text(req(r.dir, 'indented'));
    assert.equal(reply.hits[0]?.text, 'indented needle');
    assert.deepEqual(reply.hits[0]?.range, { start: 0, end: 8 });
    const long = await s.text(req(r.dir, 'xxxx'));
    assert.ok((long.hits[0]?.text.length ?? 999) <= 300);
    await s.close();
  });

  it('отменённый запрос не отдаёт ответ, а процесс git завершён: сирот нет (было: AbortError у gitGrep)', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir], slow: ['grep'] });
    const s = await session(t);
    const first = s.text(req(r.dir, 'needle'));
    await until('первый git grep запущен', () => t.pids().length === 1);
    const second = s.text(req(r.dir, 'needle again'));
    const f = await first;
    assert.equal(f.cancelled, true, 'устаревший запрос отвечает cancelled');
    assert.deepEqual((await first).hits, []);
    const [dead] = t.pids();
    await until('процесс первого запроса завершён', () => !alive(dead as number));
    await until('второй git grep запущен', () => t.pids().length === 2);
    // Закрытие окна отменяет и второй запрос: процессов git не остаётся.
    await s.close();
    assert.equal((await second).cancelled, true);
    await until('нет живых процессов git grep', () => t.pids().every((pid) => !alive(pid)));
    t.clean();
  });

  it('другой корень и другой вид запроса не отменяют друг друга', async () => {
    using a = repo({ files: BASE });
    using b = repo({ files: BASE });
    await using t = await rig({ repos: [a.dir, b.dir] });
    const s = await session(t);
    const [x, y, z] = await Promise.all([s.text(req(a.dir, 'needle')), s.text(req(b.dir, 'needle')), s.changes(req(a.dir, 'needle'))]);
    assert.equal(x.cancelled, undefined);
    assert.equal(y.cancelled, undefined);
    assert.equal(z.cancelled, undefined);
    assert.equal(x.hits.length, 2);
    await s.close();
  });

  it('корень вне корней окна и негодный запрос отклоняются до запуска git; билет закрытого окна - ответ без работы', async () => {
    using r = repo({ files: BASE });
    using other = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    const o = await openSearch(t, 'text');
    const run = (request: unknown, ticket = o.data.ticket) => t.kernel.runOwn('search', 'search.text', ticket, request);
    const before = t.calls().length;
    await assert.rejects(run(req(other.dir, 'needle')), /вне корней окна/);
    await assert.rejects(run(req(r.dir, '')), /Некорректные аргументы поиска/);
    await assert.rejects(run(req(r.dir, 'a\nb')), /Некорректные аргументы поиска/);
    assert.equal(t.calls().length, before, 'git не запускали');
    t.kernel.closeModal('search', 'search', undefined);
    await o.done;
    assert.deepEqual(await run(req(r.dir, 'needle'), o.data.ticket), { hits: [], truncated: false, stale: true });
    assert.equal(t.calls().length, before);
  });

  it('каналы поиска: путь вне репозиториев и негодный аргумент отклоняются до git, в репозитории - отвечают', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    const o = await openSearch(t, 'text');
    const run = (command: 'search.text' | 'search.changes', request: unknown) => t.kernel.runOwn('search', command, o.data.ticket, request);
    const before = t.calls().length;
    for (const outside of ['/etc', path.dirname(r.dir), `${r.dir}-evil`]) {
      await assert.rejects(run('search.text', req(outside, 'x')), /вне корней окна/);
      await assert.rejects(run('search.changes', req(outside, 'x')), /вне корней окна/);
    }
    for (const bad of [{ root: r.dir }, { root: r.dir, query: '', options: plain }, { root: r.dir, query: 'x', options: { regex: 1 } }]) {
      await assert.rejects(run('search.text', bad), /Некорректные аргументы поиска/);
      await assert.rejects(run('search.changes', bad), /Некорректные аргументы поиска/);
    }
    // Не объект вовсе - отказывает ядро по схеме команды, до обработчика плагина.
    for (const bad of [undefined, 42]) {
      await assert.rejects(run('search.text', bad), /record/);
      await assert.rejects(run('search.changes', bad), /record/);
    }
    assert.equal(t.calls().length, before, 'git не запускали');
    await run('search.text', req(r.dir, 'x'));
    await run('search.changes', req(r.dir, 'x'));
    const asked = t.calls().slice(before).flatMap((c) => / (grep|diff) /.exec(` ${c.args} `)?.[1] ?? []);
    assert.deepEqual([...new Set(asked)], ['grep', 'diff']);
    t.kernel.closeModal('search', 'search', undefined);
    await o.done;
  });

  it('git без членов поиска (cyborg.git 1.1) и без git: причина строкой, окно работает', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir], noGit: true });
    const s = await session(t);
    assert.match((await s.text(req(r.dir, 'needle'))).error ?? '', /нужен плагин git с cyborg\.git 1\.2/);
    assert.match((await s.changes(req(r.dir, 'needle'))).error ?? '', /нужен плагин git/);
    await s.close();
  });
});

describe('gitDiffSearch (search.changes)', () => {
  it('строки + и - изменённых файлов, новые файлы и добавленные в индекс', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('a.txt', 'alpha\nbeta changed\ngamma\ndelta needle\n');
    r.write('untracked.txt', 'plain\nneedle in new file\n');
    r.write('staged.txt', 'staged needle\n');
    r.git('add', 'staged.txt');
    const s = await session(t, 'changes');
    const reply = await s.changes(req(r.dir, 'needle'));
    assert.equal(reply.error, undefined);
    const found = reply.hits.map((h) => `${String(h.sign)}${h.rel}:${String(h.line)}:${h.text}`).toSorted();
    assert.deepEqual(found, ['+a.txt:4:delta needle', '+staged.txt:1:staged needle', '+untracked.txt:2:needle in new file', '-a.txt:2:beta needle']);
    await s.close();
  });

  it('удалённая строка находится, а неизменённая - нет', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('sub/b.ts', 'const other = 2;\n');
    const s = await session(t, 'changes');
    const reply = await s.changes(req(r.dir, 'Needle', { caseSensitive: true }));
    assert.deepEqual(reply.hits.map((h) => `${String(h.sign)}${h.rel}:${h.text}`), ['-sub/b.ts:export const Needle = 1;']);
    assert.equal((await s.changes(req(r.dir, 'alpha'))).hits.length, 0, 'неизменённая строка контекстом не считается');
    await s.close();
  });

  it('выражение и целое слово', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('a.txt', 'alpha\nbeta needles\ngamma needle\n');
    const s = await session(t, 'changes');
    const re = await s.changes(req(r.dir, 'needle$', { regex: true }));
    assert.deepEqual(re.hits.map((h) => `${String(h.sign)}${String(h.line)}`).toSorted(), ['+3', '-2'], 'конец строки: удалённая «beta needle» и добавленная «gamma needle»');
    const word = await s.changes(req(r.dir, 'needle', { wholeWord: true }));
    assert.deepEqual(word.hits.map((h) => `${String(h.sign)}${String(h.line)}`).toSorted(), ['+3', '-2']);
    await s.close();
  });

  it('негодное и тяжёлое выражение - причина, git не падает, поиск не висит', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('a.txt', `${'a'.repeat(40)}b\n`);
    const s = await session(t, 'changes');
    assert.match((await s.changes(req(r.dir, '(', { regex: true }))).error ?? '', /^Выражение не разобрано/);
    const started = Date.now();
    const heavy = await s.changes(req(r.dir, '(a+)+$', { regex: true }));
    assert.match(heavy.error ?? '', /слишком тяжёл/);
    assert.ok(Date.now() - started < 8000);
    await s.close();
  });

  it('не git-репозиторий и репозиторий без коммитов - причина', async () => {
    await using t = await rig();
    const fresh = path.join(t.plain, 'fresh');
    const { mkdirSync } = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    mkdirSync(fresh);
    const o = await openSearch(t, 'changes');
    // Каталог набора - корень окна, но не репозиторий; вложенный fresh - репозиторий без коммитов, но корнем окна не является: его проверяет плагин git (plugins/code/git/test).
    const reply = (await t.kernel.runOwn('search', 'search.changes', o.data.ticket, req(t.plain, 'x'))) as LinesReply;
    assert.equal(reply.error, 'Не git-репозиторий');
    execFileSync('git', ['init', '-q'], { cwd: fresh });
    t.kernel.closeModal('search', 'search', undefined);
    await o.done;
  });

  it('внешний diff, textconv и clean-фильтр из конфига репозитория не запускаются', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    const marker = path.join(t.box.root, 'marker');
    const script = path.join(t.box.root, 'evil.sh');
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat "$1" 2>/dev/null\n`, { mode: 0o755 });
    chmodSync(script, 0o755);
    r.git('config', 'diff.external', script);
    r.git('config', 'diff.evil.textconv', script);
    r.git('config', 'filter.evil.clean', `${script} %f`);
    r.write('.gitattributes', '*.txt diff=evil filter=evil\n');
    r.write('a.txt', 'alpha\nbeta needle changed\ngamma\n');
    const s = await session(t, 'changes');
    const reply = await s.changes(req(r.dir, 'needle'));
    assert.equal(existsSync(marker), false, 'команда из конфига репозитория запущена');
    assert.ok(reply.hits.length > 0);
    await s.close();
    rmSync(marker, { force: true });
  });

  it('новые файлы: двоичные, больше 1 МиБ и ссылки пропущены, не больше 300 файлов', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('bin.dat', Buffer.from('needle\0bin'));
    r.write('big.txt', `needle ${'x'.repeat(1024 * 1024)}\n`);
    r.write('ok.txt', 'needle ok\n');
    const { symlinkSync } = await import('node:fs');
    symlinkSync(path.join(r.dir, 'ok.txt'), path.join(r.dir, 'link.txt'));
    const s = await session(t, 'changes');
    assert.deepEqual(where((await s.changes(req(r.dir, 'needle'))).hits), ['ok.txt:1']);
    for (let i = 0; i < 320; i++) r.write(`many/f${String(i).padStart(3, '0')}.txt`, 'manyneedle\n');
    const many = await s.changes(req(r.dir, 'manyneedle'));
    // В список попадают первые 300 новых файлов по имени: bin.dat, big.txt и link.txt (пропущены) идут раньше many/*, ok.txt - позже.
    assert.equal(many.hits.length, 297);
    await s.close();
  });

  it('отмена: процесс git diff завершён вместе с запросом', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir], slow: ['diff'] });
    r.write('a.txt', 'changed\n');
    const s = await session(t, 'changes');
    const pending = s.changes(req(r.dir, 'needle'));
    await until('git diff запущен', () => t.pids().length === 1);
    await s.close();
    assert.equal((await pending).cancelled, true);
    await until('процесс git diff завершён', () => t.pids().every((pid) => !alive(pid)));
  });
});

describe('matchLines', () => {
  it('подстрока и целое слово по кириллице и латинице', () => {
    const texts = ['Привет мир', 'приветствие', 'say hello', 'Hello!'];
    assert.deepEqual(matchLines(texts, req('', 'привет'), 10).ranges.map((r) => !!r), [true, true, false, false]);
    assert.deepEqual(matchLines(texts, req('', 'привет', { wholeWord: true }), 10).ranges.map((r) => !!r), [true, false, false, false]);
    assert.deepEqual(matchLines(texts, req('', 'hello', { wholeWord: true }), 10).ranges.map((r) => !!r), [false, false, true, true]);
  });

  it('выражение на катастрофическом переборе отклоняется, а не вешает процесс', () => {
    const started = Date.now();
    const { error } = matchLines([`${'a'.repeat(40)}b`], req('', '(a+)+$', { regex: true }), 10);
    assert.match(error ?? '', /слишком тяжёл/);
    assert.ok(Date.now() - started < 5000);
  });

  it('время на сравнение ограничено: часы ушли за предел - причина, а не бесконечный цикл (было: vm с таймаутом 2 с)', () => {
    let clock = 0;
    const now = () => (clock += 900);
    const { error, ranges } = matchLines(Array.from({ length: 50 }, () => 'needle'), req('', 'nee+dle', { regex: true }), 1000, now);
    assert.match(error ?? '', /не уложилось в 2 с/);
    assert.ok(ranges.every((r) => r === null));
  });

  it('предел: после limit совпадений сравнение останавливается', () => {
    const texts = Array.from({ length: 50 }, () => 'needle');
    const { ranges } = matchLines(texts, req('', 'needle', { regex: true }), 5);
    assert.equal(ranges.filter(Boolean).length, 6);
  });
});

describe('validateSearchRequest и SearchRunner', () => {
  it('форма, запрос и переключатели проверяются', () => {
    assert.ok(validateSearchRequest(req('/r', 'x')));
    for (const bad of [
      null,
      'x',
      { root: 1, query: 'x', options: plain },
      { root: '/r', query: '', options: plain },
      { root: '/r', query: 'a\nb', options: plain },
      { root: '/r', query: 'a\0b', options: plain },
      { root: '/r', query: 'x'.repeat(501), options: plain },
      { root: '/r', query: 'x'.repeat(201), options: { ...plain, regex: true } },
      { root: '/r', query: 'x', options: { regex: 1, caseSensitive: false, wholeWord: false } },
      { root: '/r', query: 'x' },
    ]) {
      assert.equal(validateSearchRequest(bad), null, JSON.stringify(bad));
    }
  });

  it('новый запрос того же вида отменяет прежний; другой вид не затронут', async () => {
    const runner = new SearchRunner();
    const empty = { hits: [], truncated: false } as { hits: never[]; truncated: boolean; cancelled?: true };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = runner.run('text', async () => (await gate, { ...empty, truncated: true }), empty);
    const other = runner.run('changes', async () => ({ ...empty, truncated: true }), empty);
    const second = runner.run('text', async () => empty, empty);
    release();
    assert.equal((await first).cancelled, true);
    assert.equal((await second).cancelled, undefined);
    assert.equal((await other).cancelled, undefined);
  });
});
