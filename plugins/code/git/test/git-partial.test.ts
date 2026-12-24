// Репозиторий, где команда из конфига запустилась бы сама: partial clone докачивает недостающие объекты транспортом из конфига. Чтение содержимого, поиск и смена ветки
// в таком репозитории отказывают; проверяется на настоящем клоне `--filter=blob:none`, где вместо транспорта стоит команда, оставляющая метку.
// И область поиска по изменениям: корень бывает подкаталогом репозитория, изменения вне него не выдаются.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { repo, rig } from './kit.ts';

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const sh = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });

/** Несколько строк: правку с переименованием git узнаёт только по содержимому прежнего файла. */
const BASE = 'needle\ntwo\nthree\nfour\nfive\n';

/** Клон без содержимого файлов; `marker` появляется, когда git запустил транспорт из конфига репозитория. */
function partialClone(): { dir: string; marker: string; [Symbol.dispose](): void } {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-partial-')));
  const origin = path.join(base, 'origin');
  const dir = path.join(base, 'work');
  const marker = path.join(base, 'ran');
  sh(base, 'init', '-q', '-b', 'main', 'origin');
  mkdirSync(path.join(origin, 'sub'));
  writeFileSync(path.join(origin, 'sub', 'a.txt'), BASE);
  sh(origin, 'add', '.');
  sh(origin, 'commit', '-qm', 'init');
  sh(origin, 'branch', 'feature');
  sh(origin, 'config', 'uploadpack.allowFilter', 'true');
  sh(base, 'clone', '-q', '--filter=blob:none', '--no-checkout', `file://${origin}`, dir);
  sh(dir, 'read-tree', 'HEAD');
  const transport = path.join(base, 'transport.sh');
  writeFileSync(transport, `#!/bin/sh\n: > '${marker}'\nexit 1\n`);
  chmodSync(transport, 0o755);
  sh(dir, 'config', 'remote.origin.uploadpack', transport);
  mkdirSync(path.join(dir, 'sub'));
  writeFileSync(path.join(dir, 'sub', 'a.txt'), 'needle изменён\n');
  return { dir, marker, [Symbol.dispose]: () => rmSync(base, { recursive: true, force: true }) };
}

/** Как репозиторий объявляет себя partial clone: по ключу `promisor` и по одному фильтру без него. */
const KINDS = [
  { name: 'обычный partial clone', unset: [] as string[], key: /remote\.origin\.(promisor|partialclonefilter)|extensions\.partialclone/ },
  { name: 'остался один partialclonefilter', unset: ['remote.origin.promisor'], key: /remote\.origin\.partialclonefilter/ },
];

describe('git: partial clone не читается и не переключается, команда из конфига не запускается', () => {
  for (const kind of KINDS) {
    it(kind.name, async () => {
      using r = partialClone();
      for (const key of kind.unset) sh(r.dir, 'config', '--unset', key);
      await using t = await rig({ repos: [r.dir] });
      assert.equal(await t.git.headContent(path.join(r.dir, 'sub', 'a.txt')), null);
      const grep = await t.git.grep(r.dir, { query: 'needle', regex: false, caseSensitive: false, wholeWord: false });
      assert.deepEqual(grep.hits, []);
      assert.match(grep.error ?? '', kind.key);
      const changes = await t.git.changes(r.dir);
      assert.deepEqual([changes.lines, changes.untracked], [[], []]);
      assert.match(changes.error ?? '', kind.key);
      assert.match((await t.git.switch(r.dir, 'feature')).error ?? '', kind.key);
      assert.ok(t.logs.some((line) => line.startsWith('headContent ') && kind.key.test(line)), t.logs.join('\n'));
      assert.ok(!existsSync(r.marker), 'команда из конфига репозитория запускалась');
    });
  }

  it('фильтр репозитория чтению не помеха: содержимое, поиск и изменения отдаются', async () => {
    using r = repo({ files: { 'a.txt': 'alpha\n' } });
    await using t = await rig({ repos: [r.dir] });
    r.git('config', 'filter.x.smudge', 'cat');
    r.write('a.txt', 'alpha needle\n');
    assert.equal(await t.git.headContent(path.join(r.dir, 'a.txt')), 'alpha\n');
    assert.equal((await t.git.grep(r.dir, { query: 'needle', regex: false, caseSensitive: false, wholeWord: false })).hits.length, 1);
    assert.equal((await t.git.changes(r.dir)).error, undefined);
  });
});

describe('git.changes: корень-подкаталог', () => {
  it('изменения и новые файлы вне корня не выдаются, пути - от корня', async () => {
    using r = repo({ files: { 'outside.txt': 'вне\n', 'sub/inside.txt': 'внутри\n' } });
    const sub = path.join(r.dir, 'sub');
    await using t = await rig({ repos: [r.dir], extraRoots: [sub] });
    r.write('outside.txt', 'вне, правка\n');
    r.write('outside-new.txt', 'новый вне\n');
    r.write('sub/inside.txt', 'внутри, правка\n');
    r.write('sub/inside-new.txt', 'новый внутри\n');
    const reply = await t.git.changes(sub);
    assert.deepEqual([...new Set(reply.lines.map((l) => l.rel))], ['inside.txt']);
    assert.deepEqual(reply.untracked, ['inside-new.txt']);
    assert.ok(reply.lines.some((l) => l.sign === '+' && l.text === 'внутри, правка'));
  });
});

/** Переименование с правкой в индексе, без чтения прежнего содержимого: его в клоне нет. */
function stageRename(dir: string): void {
  const text = BASE.replace('five', 'FIVE');
  writeFileSync(path.join(dir, 'sub', 'b.txt'), text);
  sh(dir, 'update-index', '--add', 'sub/b.txt');
  sh(dir, 'update-index', '--force-remove', 'sub/a.txt');
  rmSync(path.join(dir, 'sub', 'a.txt'));
}

describe('git: status в partial clone', () => {
  for (const oldGit of [false, true]) {
    const name = oldGit ? 'git без GIT_NO_LAZY_FETCH' : 'как есть';

    it(`переименование с правкой: отметки есть, докачки нет (${name})`, async () => {
      using r = partialClone();
      stageRename(r.dir);
      // Конфиг репозитория не открывает транспорт заново.
      sh(r.dir, 'config', 'protocol.allow', 'always');
      sh(r.dir, 'config', 'protocol.file.allow', 'always');
      await using t = await rig({ repos: [r.dir], oldGit });
      const status = await t.git.status(r.dir);
      assert.deepEqual(status?.changes.map((c) => `${c.index}${c.worktree} ${c.path}`).toSorted(), ['A  sub/b.txt', 'D  sub/a.txt']);
      assert.equal((await t.tree.marks(r.dir)).length, 2);
      assert.ok(!existsSync(r.marker), 'команда из конфига репозитория запускалась');
    });

    it(`переводы строк по конфигу репозитория: докачки нет (${name})`, async () => {
      using r = partialClone();
      sh(r.dir, 'config', 'core.autocrlf', 'true');
      writeFileSync(path.join(r.dir, 'sub', 'a.txt'), 'needle\r\nиначе\r\n');
      await using t = await rig({ repos: [r.dir], oldGit });
      // Старый git без прежнего содержимого статус не считает: отказ, а не докачка.
      const status = await t.git.status(r.dir).catch(() => undefined);
      if (!oldGit) assert.deepEqual(status?.changes.map((c) => `${c.index}${c.worktree} ${c.path}`), [' M sub/a.txt']);
      assert.ok(!existsSync(r.marker), 'команда из конфига репозитория запускалась');
    });
  }
});
