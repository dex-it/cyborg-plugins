// Конфиг репозитория недоверенный: ни один член контракта не должен запускать команду из него.

import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { repo, rig } from './kit.ts';

/** События хуков, до которых дотягиваются команды плагина. Хуки из конфига есть с git 2.54, старшие версии эти ключи не читают. */
const EVENTS = ['post-checkout', 'post-index-change', 'reference-transaction', 'pre-auto-gc', 'post-merge', 'post-rewrite'];

describe('git: хуки из конфига репозитория не запускаются', () => {
  it('чтение, поиск по изменениям и смена ветки работают, ни одна команда из конфига не выполнена', async () => {
    using r = repo({ files: { 'a.txt': 'alpha\n' }, branches: ['feature'] });
    await using t = await rig({ repos: [r.dir] });
    const marker = path.join(t.box.root, 'hook-ran');
    for (const event of EVENTS) {
      // Имя с точкой: перекрытие должно выключить хук и с ним.
      r.git('config', `hook.x.${event}.command`, `echo ${event} >> '${marker}' #`);
      r.git('config', `hook.x.${event}.event`, event);
    }
    r.write('a.txt', 'alpha needle\n');

    assert.ok((await t.git.status(r.dir))?.changes.length);
    await t.tree.marks(r.dir);
    assert.equal(await t.git.headContent(path.join(r.dir, 'a.txt')), 'alpha\n');
    await t.git.branches(r.dir);
    await t.git.remotes(r.dir);
    await t.git.files(r.dir);
    assert.equal((await t.git.grep(r.dir, { query: 'needle', regex: false, caseSensitive: false, wholeWord: false })).hits.length, 1);
    assert.equal((await t.git.changes(r.dir)).error, undefined);
    assert.deepEqual(await t.git.switch(r.dir, 'feature'), {});
    assert.equal(await t.git.branch(r.dir), 'feature');
    assert.equal(existsSync(marker), false, existsSync(marker) ? readFileSync(marker, 'utf8') : '');
  });

  // Имя хука бывает пустым (`[hook ""]`) или отсутствует вовсе (`[hook]`, ключ `hook.command`).
  for (const section of ['[hook ""]', '[hook]']) {
    it(`хук из секции ${section} не запускается`, async () => {
      using r = repo({ files: { 'a.txt': 'alpha\n' }, branches: ['feature'] });
      await using t = await rig({ repos: [r.dir] });
      const marker = path.join(t.box.root, 'hook-ran');
      const events = EVENTS.map((event) => `\tevent = ${event}\n`).join('');
      appendFileSync(path.join(r.dir, '.git', 'config'), `${section}\n\tcommand = "echo ran >> '${marker}' #"\n${events}`);
      r.write('a.txt', 'alpha needle\n');

      assert.ok((await t.git.status(r.dir))?.changes.length);
      assert.equal((await t.git.changes(r.dir)).error, undefined);
      assert.deepEqual(await t.git.switch(r.dir, 'feature'), {});
      assert.equal(existsSync(marker), false, 'команда хука выполнена');
    });
  }
});

describe('git: команды git-lfs из конфига репозитория', () => {
  it('расширение: status, changes и смена ветки отказывают, чтение объектов работает', async () => {
    using r = repo({ files: { 'a.txt': 'alpha\n' }, branches: ['feature'] });
    await using t = await rig({ repos: [r.dir] });
    // Имя в ключе git хранит как написано.
    r.git('config', 'lfs.Extension.x.clean', 'cat');
    r.write('a.txt', 'alpha needle\n');

    await assert.rejects(t.git.status(r.dir), /lfs\.Extension\.x\.clean/);
    assert.match((await t.git.changes(r.dir)).error ?? '', /git-lfs/);
    assert.match((await t.git.switch(r.dir, 'feature')).error ?? '', /lfs\.Extension\.x\.clean/);
    assert.equal(await t.git.headContent(path.join(r.dir, 'a.txt')), 'alpha\n');
  });

  it('программа передачи: смена ветки отказывает, status и чтение работают', async () => {
    using r = repo({ files: { 'a.txt': 'alpha\n' }, branches: ['feature'] });
    await using t = await rig({ repos: [r.dir] });
    r.git('config', 'lfs.customtransfer.x.path', 'true');
    r.write('a.txt', 'alpha needle\n');

    assert.ok((await t.git.status(r.dir))?.changes.length);
    assert.equal((await t.git.changes(r.dir)).error, undefined);
    assert.match((await t.git.switch(r.dir, 'feature')).error ?? '', /lfs\.customtransfer\.x\.path/);
    assert.equal(await t.git.branch(r.dir), 'main');
  });
});
