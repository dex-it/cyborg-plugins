// Члены поиска `cyborg.git` 1.2 (`grep`, `changes`): перенос части git-search.test.ts ai-cyborg (`gitGrep`, `parseDiff`, часть `gitDiffSearch`), которую выполняет владелец права process на git.
// Сравнение строк изменений с запросом и подсветка - в плагине `search`. Утверждения те же; меняется доступ: вызов члена контракта через границу плагинов.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { GitGrepRequest } from '@cyborg-plugins/contracts';
import * as args from '../args.ts';
import { parseDiff } from '../search.ts';
import { repo, rig, until } from './kit.ts';

const plain: GitGrepRequest = { query: '', regex: false, caseSensitive: false, wholeWord: false };
const q = (query: string, options: Partial<GitGrepRequest> = {}): GitGrepRequest => ({ ...plain, query, ...options });
const where = (hits: readonly { rel: string; line: number }[]) => hits.map((h) => `${h.rel}:${h.line}`).toSorted();
const BASE = { 'a.txt': 'alpha\nbeta needle\ngamma\n', 'sub/b.ts': 'export const Needle = 1;\nconst other = 2;\n', '.gitignore': 'ignored.txt\n' };

describe('parseDiff', () => {
  it('изменение, добавление и удаление: знак, файл, номера строк рабочего файла', () => {
    const out = [
      'diff --git a.txt a.txt', 'index 1..2 100644', '--- a.txt', '+++ a.txt', '@@ -2 +2 @@', '-beta needle', '+beta NEEDLE', '@@ -3,0 +4,2 @@', '+added one', '+added two',
      'diff --git gone.txt gone.txt', 'deleted file mode 100644', '--- gone.txt', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-old one', '-old two',
      'diff --git new.txt new.txt', 'new file mode 100644', '--- /dev/null', '+++ new.txt', '@@ -0,0 +1 @@', '+fresh', '',
    ].join('\n');
    assert.deepEqual(parseDiff(out), [
      { rel: 'a.txt', line: 2, sign: '-', text: 'beta needle' },
      { rel: 'a.txt', line: 2, sign: '+', text: 'beta NEEDLE' },
      { rel: 'a.txt', line: 4, sign: '+', text: 'added one' },
      { rel: 'a.txt', line: 5, sign: '+', text: 'added two' },
      { rel: 'gone.txt', line: 1, sign: '-', text: 'old one' },
      { rel: 'gone.txt', line: 1, sign: '-', text: 'old two' },
      { rel: 'new.txt', line: 1, sign: '+', text: 'fresh' },
    ]);
  });

  it('строка удаления, похожая на заголовок файла, не меняет файл; «No newline» пропускается; путь с пробелом и табом', () => {
    const out = ['diff --git my file.txt my file.txt', '--- my file.txt\t', '+++ my file.txt\t', '@@ -1,2 +1,2 @@', '--- not a header', '-second', '\\ No newline at end of file', '++++ plus', '+replacement', ''].join('\n');
    assert.deepEqual(parseDiff(out), [
      { rel: 'my file.txt', line: 1, sign: '-', text: '-- not a header' },
      { rel: 'my file.txt', line: 1, sign: '-', text: 'second' },
      { rel: 'my file.txt', line: 1, sign: '+', text: '+++ plus' },
      { rel: 'my file.txt', line: 2, sign: '+', text: 'replacement' },
    ]);
  });

  it('двоичный файл и пустой вывод - пусто', () => {
    assert.deepEqual(parseDiff('diff --git b.bin b.bin\nBinary files a/b.bin and b/b.bin differ\n'), []);
    assert.deepEqual(parseDiff(''), []);
  });
});

describe('git.grep', () => {
  it('подстрока без учёта регистра: отслеживаемые и новые файлы, игнорируемые и двоичные мимо', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('new.txt', 'a new NEEDLE here\n');
    r.write('ignored.txt', 'needle\n');
    r.write('bin.dat', Buffer.from('needle\0binary'));
    const reply = await t.git.grep(r.dir, q('needle'));
    assert.equal(reply.error, undefined);
    assert.deepEqual(where(reply.hits), ['a.txt:2', 'new.txt:1', 'sub/b.ts:1']);
    assert.equal(reply.hits.find((h) => h.rel === 'a.txt')?.text, 'beta needle');
    assert.equal(reply.truncated, false);
    t.clean();
  });

  it('с учётом регистра и целое слово', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    assert.deepEqual(where((await t.git.grep(r.dir, q('needle', { caseSensitive: true }))).hits), ['a.txt:2']);
    r.write('w.txt', 'needles\nthe needle.\n');
    assert.deepEqual(where((await t.git.grep(r.dir, q('needle', { wholeWord: true }))).hits), ['a.txt:2', 'sub/b.ts:1', 'w.txt:2']);
  });

  it('регулярное выражение PCRE: \\b, \\d', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('n.txt', 'item 42 and item 7\n');
    assert.deepEqual(where((await t.git.grep(r.dir, q('\\bitem \\d+', { regex: true }))).hits), ['n.txt:1']);
  });

  it('негодное выражение - причина, а не исключение', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    const reply = await t.git.grep(r.dir, q('(', { regex: true }));
    assert.deepEqual(reply.hits, []);
    assert.match(reply.error ?? '', /^Выражение не разобрано: /);
  });

  it('запрос, начинающийся с дефиса, - запрос, а не флаг git и не запрещённый флаг шлюза', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('flags.txt', 'run with --help now\n');
    assert.deepEqual(where((await t.git.grep(r.dir, q('--help'))).hits), ['flags.txt:1']);
    assert.deepEqual(where((await t.git.grep(r.dir, q('-n'))).hits), []);
    assert.deepEqual(where((await t.git.grep(r.dir, q('--output=x'))).hits), []);
    assert.deepEqual(where((await t.git.grep(r.dir, q('-c'))).hits), []);
    t.clean();
  });

  it('вне git: каталог целиком', async () => {
    await using t = await rig();
    const dir = path.join(t.plain, 'nogit');
    mkdirSync(path.join(dir, 'x'), { recursive: true });
    writeFileSync(path.join(dir, 'x', 'y.txt'), 'find me\n');
    const reply = await t.git.grep(dir, q('find me'));
    assert.equal(reply.error, undefined);
    assert.deepEqual(where(reply.hits), ['x/y.txt:1']);
  });

  it('больше предела: первые 500 и признак обрезки', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('many.txt', Array.from({ length: 620 }, (_, i) => `line ${String(i)} marker`).join('\n') + '\n');
    const reply = await t.git.grep(r.dir, q('marker'));
    assert.equal(reply.hits.length, 500);
    assert.equal(reply.truncated, true);
  });

  it('строка длиннее 1000 знаков обрезана', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('long.txt', `${'x'.repeat(3000)}\n`);
    assert.equal((await t.git.grep(r.dir, q('xxxx'))).hits[0]?.text.length, 1000);
  });

  it('форма запроса проверяется до запуска git: пустой, с переводом строки и NUL, длиннее предела, не те типы', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    t.mark();
    for (const bad of [q(''), q('a\nb'), q('a\0b'), q('x'.repeat(501)), q('x'.repeat(201), { regex: true }), { ...q('x'), regex: 1 }, null, 'x']) {
      await assert.rejects(t.git.grep(r.dir, bad as GitGrepRequest), /Некорректные аргументы git\.grep/, JSON.stringify(bad));
    }
    assert.deepEqual(t.since(), []);
  });

  it('отменённый запрос не отдаёт ответ, а процесс git завершён: сирот нет', async () => {
    using r = repo({ files: BASE });
    const pids = path.join(r.dir, '..', `pids-${path.basename(r.dir)}`);
    const bin = path.join(r.dir, '..', `slowgrep-${path.basename(r.dir)}`);
    mkdirSync(bin, { recursive: true });
    const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" grep "*) echo $$ >> '${pids}'; exec sleep 60;; esac\nexec '${real}' "$@"\n`);
    chmodSync(path.join(bin, 'git'), 0o755);
    try {
      await using t = await rig({ repos: [r.dir], noWrap: true, os: { env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: r.dir } } });
      const abort = new AbortController();
      const pending = t.git.grep(r.dir, q('needle'), abort.signal);
      const settled = assert.rejects(pending, { code: 'Cancelled' });
      await until('git grep запущен', () => existsSync(pids));
      const pid = Number(execFileSync('cat', [pids], { encoding: 'utf8' }).trim().split('\n')[0]);
      abort.abort();
      await settled;
      await until('процесс git завершён', () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      });
    } finally {
      rmSync(pids, { force: true });
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe('git.changes', () => {
  it('строки + и - изменённых файлов, добавленные в индекс и список новых файлов', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    r.write('a.txt', 'alpha\nbeta changed\ngamma\ndelta needle\n');
    r.write('untracked.txt', 'plain\nneedle in new file\n');
    r.write('staged.txt', 'staged needle\n');
    r.git('add', 'staged.txt');
    const reply = await t.git.changes(r.dir);
    assert.equal(reply.error, undefined);
    assert.deepEqual(reply.untracked, ['untracked.txt']);
    assert.deepEqual(reply.lines.map((l) => `${l.sign}${l.rel}:${String(l.line)}:${l.text}`).toSorted(), ['+a.txt:2:beta changed', '+a.txt:4:delta needle', '+staged.txt:1:staged needle', '-a.txt:2:beta needle']);
    t.clean();
  });

  it('не git-репозиторий и репозиторий без коммитов - причина', async () => {
    await using t = await rig();
    assert.equal((await t.git.changes(t.plain)).error, 'Не git-репозиторий');
    const fresh = path.join(t.plain, 'fresh');
    mkdirSync(fresh);
    execFileSync('git', ['init', '-q'], { cwd: fresh });
    writeFileSync(path.join(fresh, 'f.txt'), 'x\n');
    assert.equal((await t.git.changes(fresh)).error, 'Нет коммита HEAD для сравнения');
  });

  it('внешний diff, textconv и clean-фильтр из конфига репозитория не запускаются', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({ repos: [r.dir] });
    const marker = path.join(t.box.root, 'marker');
    const script = path.join(t.box.root, 'evil.sh');
    writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat "$1" 2>/dev/null\n`, { mode: 0o755 });
    r.git('config', 'diff.external', script);
    r.git('config', 'diff.evil.textconv', script);
    r.git('config', 'filter.evil.clean', `${script} %f`);
    r.write('.gitattributes', '*.txt diff=evil filter=evil\n');
    r.write('a.txt', 'alpha\nbeta needle changed\ngamma\n');
    const reply = await t.git.changes(r.dir);
    assert.equal(existsSync(marker), false, 'команда из конфига репозитория запущена');
    assert.ok(reply.lines.some((l) => l.sign === '+' && l.text.includes('changed')), JSON.stringify(reply));
  });

  it('путь не в ASCII приходит без escape-последовательностей', async () => {
    using r = repo({ files: { 'файл.txt': 'раз\n' } });
    await using t = await rig({ repos: [r.dir] });
    r.write('файл.txt', 'два\n');
    assert.deepEqual((await t.git.changes(r.dir)).lines.map((l) => `${l.sign}${l.rel}`).toSorted(), ['+файл.txt', '-файл.txt']);
  });
});

describe('git: правила поиска в шлюзе', () => {
  it('флаги, запускающие программу или меняющие область поиска, и чужие аргументы diff отклоняет шлюз до запуска git', async () => {
    using r = repo({ files: BASE });
    await using t = await rig({
      repos: [r.dir],
      extra: [
        {
          manifest: { id: 'rogue', version: '1.0.0', engines: { cyborg: '^1' }, commands: { 'rogue.run': { args: ['string', 'array'] } }, permissions: { 'fs.read': ['workspace'], process: JSON.parse(JSON.stringify(rulesOf())) } },
          module: {
            activate(ctx) {
              ctx.commands.register('rogue.run', async (cwd, argv) => {
                try {
                  const res = await ctx.os.process?.run('git', argv as string[], { cwd: String(cwd) });
                  return { ok: true, code: res?.code };
                } catch (e) {
                  return { ok: false, code: (e as { code?: string }).code };
                }
              });
              return undefined;
            },
          },
        },
      ],
    });
    await t.kernel.waitForJournal({ kind: 'activated', pluginId: 'rogue' });
    const run = (argv: string[]) => t.kernel.run('rogue.run', r.dir, argv) as Promise<{ ok: boolean; code?: string | number }>;
    const safe = [...args.SAFE_ARGS];
    const denied = { ok: false, code: 'PermissionDenied' };
    for (const tail of [['-O', 'x'], ['--open-files-in-pager=touch x'], ['-f', 'x'], ['--no-index'], ['--recurse-submodules'], ['--textconv'], ['-c', 'x=y']]) {
      assert.deepEqual(await run([...safe, ...args.GREP_REPO_ARGS, ...tail]), denied, tail.join(' '));
    }
    assert.deepEqual(await run([...safe, ...args.GREP_PLAIN_ARGS, '--untracked']), denied);
    assert.deepEqual(await run([...safe, ...args.DIFF_ARGS, '--ext-diff']), denied);
    assert.deepEqual(await run([...safe, 'diff', 'HEAD']), denied, 'diff без закреплённых флагов');
    assert.deepEqual(await run([...safe, ...args.GREP_REPO_ARGS, '-F', '-e--help', '--', '.']), { ok: true, code: 1 });
  });
});

import { readFileSync } from 'node:fs';
function rulesOf(): unknown {
  return (JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'manifest.json'), 'utf8')) as { permissions: { process: unknown } }).permissions.process;
}
