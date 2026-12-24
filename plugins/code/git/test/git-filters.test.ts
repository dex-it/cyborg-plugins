// Перенос git-filters.test.ts ai-cyborg: `status` не запускает драйверы фильтров из конфига репозитория и вложенных репозиториев.
// Те же репозитории и те же утверждения о маркере «фильтр выполнен»; отличие одно: где ai-cyborg отвечал пустым статусом (не репозиторий, ключи собрать не вышло),
// `status` отвечает `null` (не репозиторий) или отказом (сбор ключей не удался): пустой ответ скрыл бы от потребителя, что статус неизвестен.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { filterOverrides, type FilterHost } from '../filters.ts';
import { letters, repo, rig, type Repo } from './kit.ts';

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
/** Настоящий git вне плагина: подготовка репозиториев (в том числе вложенных, куда `fixtureRepo` не заглядывает). */
function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', '-C', cwd, ...args], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, '.gitattributes'), '* filter=x\n');
  writeFileSync(path.join(dir, 'f.txt'), 'a\n');
  sh(dir, 'add', '.');
  sh(dir, 'commit', '-q', '-m', 'init');
}

// Фильтр запускается только у файла с изменившимся mtime при прежних размере и содержимом.
function touchOld(file: string | Buffer): void {
  const old = new Date('2020-01-01T00:00:00Z');
  utimesSync(file, old, old);
}

/** Маркер, который создаёт драйвер фильтра, и сам драйвер (скрипт-«cat»). */
function driver(dir: string): { marker: string; script: string } {
  const marker = path.join(dir, 'filter-ran');
  const script = path.join(dir, 'filter.sh');
  writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
  chmodSync(script, 0o755);
  return { marker, script };
}

const filterRepo = (): Repo => repo({ files: { '.gitattributes': '* filter=x\n', 'f.txt': 'a\n' } });

describe('git: status не запускает фильтры из конфига репозитория', () => {
  for (const key of ['clean', 'process']) {
    it(`status не запускает filter.x.${key} из конфига репозитория`, async () => {
      using r = filterRepo();
      await using t = await rig({ repos: [r.dir] });
      const { marker, script } = driver(t.box.root);
      r.git('config', `filter.x.${key}`, script);
      r.git('config', 'filter.x.required', 'true');
      touchOld(path.join(r.dir, 'f.txt'));
      r.write('new.txt', 'n\n');
      // Контроль: без перекрытия этот же git status запускает драйвер - иначе проверка ниже ничего бы не доказывала.
      try {
        execFileSync('git', ['status', '--porcelain'], { cwd: r.dir, stdio: 'ignore', env: ENV });
      } catch {
        // `required` у фильтра, не говорящего по протоколу, роняет и сам контроль: важен только маркер.
      }
      assert.ok(existsSync(marker), 'контроль: без защиты драйвер фильтра выполняется');
      rmSync(marker, { force: true });
      touchOld(path.join(r.dir, 'f.txt'));

      const status = await t.git.status(r.dir);

      assert.equal(existsSync(marker), false, 'драйвер фильтра выполнен');
      assert.ok(status);
      assert.equal(letters(status)['new.txt'], '?');
    });
  }

  it('status не запускает фильтр из конфига вложенного репозитория (подмодуль)', async () => {
    using inner = filterRepo();
    using outer = repo({ files: { 'a.txt': 'a\n' } });
    await using t = await rig({ repos: [outer.dir] });
    const { marker, script } = driver(t.box.root);
    sh(outer.dir, 'submodule', 'add', '-q', inner.dir, 'sub');
    sh(outer.dir, 'commit', '-q', '-m', 'sub');
    sh(path.join(outer.dir, 'sub'), 'config', 'filter.x.clean', script);
    touchOld(path.join(outer.dir, 'sub', 'f.txt'));

    await t.git.status(outer.dir);

    assert.equal(existsSync(marker), false, 'драйвер фильтра вложенного репозитория выполнен');
  });

  // Пустое имя - тоже имя: `filter=` в .gitattributes выбирает драйвер секции `[filter ""]`.
  it('status не запускает фильтр с пустым именем', async () => {
    using r = repo({ files: { '.gitattributes': 'f.txt filter=\n', 'f.txt': 'a\n' } });
    await using t = await rig({ repos: [r.dir] });
    const { marker, script } = driver(t.box.root);
    appendFileSync(path.join(r.dir, '.git', 'config'), `[filter ""]\n\tclean = ${script}\n\trequired = true\n`);
    touchOld(path.join(r.dir, 'f.txt'));
    execFileSync('git', ['status', '--porcelain'], { cwd: r.dir, stdio: 'ignore', env: ENV });
    assert.ok(existsSync(marker), 'контроль: без защиты драйвер фильтра выполняется');
    rmSync(marker);
    // Другое время: контрольный status уже записал прежнее в индекс.
    utimesSync(path.join(r.dir, 'f.txt'), new Date('2021-01-01'), new Date('2021-01-01'));

    const status = await t.git.status(r.dir);

    assert.equal(existsSync(marker), false, 'драйвер фильтра выполнен');
    assert.deepEqual(status?.changes, []);
  });

  // `git switch` сам запускает `git status` в заполненном подмодуле, поэтому перекрытия нужны и там.
  it('switch не запускает фильтр из конфига подмодуля', async () => {
    using inner = filterRepo();
    using outer = repo({ files: { 'a.txt': 'a\n' } });
    await using t = await rig({ repos: [outer.dir] });
    const { marker, script } = driver(t.box.root);
    sh(outer.dir, 'submodule', 'add', '-q', inner.dir, 'sub');
    sh(outer.dir, 'commit', '-q', '-m', 'sub');
    // Ветка с тем же подмодулем: иначе `switch` в него не заглядывает.
    sh(outer.dir, 'branch', 'other');
    sh(path.join(outer.dir, 'sub'), 'config', 'filter.x.clean', script);
    touchOld(path.join(outer.dir, 'sub', 'f.txt'));

    assert.deepEqual(await t.git.switch(outer.dir, 'other'), {});

    assert.equal(existsSync(marker), false, 'драйвер фильтра подмодуля выполнен');
  });

  // Подмодуля в текущей ветке нет, а каталог с репозиторием на диске есть: перекрытию его ключи взять неоткуда.
  it('switch не запускает фильтр и хук вложенного репозитория, чей gitlink есть только в целевой ветке', async () => {
    using r = repo({ files: { 'a.txt': 'a\n' }, branches: ['plain'] });
    await using t = await rig({ repos: [r.dir] });
    const { marker, script } = driver(t.box.root);
    const sub = path.join(r.dir, 'sub');
    makeRepo(sub);
    sh(r.dir, 'switch', '-q', '-c', 'with');
    sh(r.dir, '-c', 'advice.addEmbeddedRepo=false', 'add', 'sub');
    sh(r.dir, 'commit', '-q', '-m', 'gitlink');
    sh(r.dir, 'switch', '-q', 'plain');
    sh(sub, 'config', 'filter.x.clean', script);
    sh(sub, 'config', 'hook.h.command', `touch '${marker}' #`);
    sh(sub, 'config', 'hook.h.event', 'post-index-change');
    touchOld(path.join(sub, 'f.txt'));

    assert.deepEqual(await t.git.switch(r.dir, 'with'), {});

    assert.equal(await t.git.branch(r.dir), 'with');
    assert.equal(existsSync(marker), false, 'команда из конфига вложенного репозитория выполнена');
  });

  // `core.worktree` увёл бы git в другое дерево, где лежит свой `sub` со своим конфигом, а ключи собраны по каталогу проекта.
  it('core.worktree репозитория не читается: status, changes, files и switch остаются в каталоге проекта', async () => {
    using r = repo({ files: { 'a.txt': 'a\n' } });
    await using t = await rig({ repos: [r.dir] });
    const { marker, script } = driver(t.box.root);
    const other = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-git-other-')));
    try {
      const sub = path.join(other, 'sub');
      makeRepo(sub);
      writeFileSync(path.join(other, 'a.txt'), 'outside-line\n');
      writeFileSync(path.join(other, 'outside.txt'), 'x\n');
      r.git('update-index', '--add', '--cacheinfo', `160000,${sh(sub, 'rev-parse', 'HEAD').trim()},sub`);
      r.git('commit', '-q', '-m', 'gitlink');
      mkdirSync(path.join(r.dir, 'sub'));
      sh(sub, 'config', 'filter.x.clean', script);
      touchOld(path.join(sub, 'f.txt'));
      r.git('config', 'core.worktree', other);

      assert.deepEqual((await t.git.status(r.dir))?.changes, []);
      const changes = await t.git.changes(r.dir);
      assert.deepEqual([changes.lines, changes.untracked, changes.error], [[], [], undefined]);
      assert.ok(!(await t.git.files(r.dir))?.includes('outside.txt'));
      assert.equal(await t.git.root(r.dir), r.dir);
      assert.equal(existsSync(marker), false, 'драйвер фильтра выполнен');

      // Смена ветки выписывает файлы в каталог проекта, а не в дерево из конфига.
      sh(r.dir, '-c', 'core.worktree=.', 'switch', '-q', '-c', 'next');
      writeFileSync(path.join(r.dir, 'a.txt'), 'next\n');
      sh(r.dir, '--work-tree=.', 'commit', '-q', '-a', '-m', 'next');
      sh(r.dir, '--work-tree=.', 'switch', '-q', 'main');
      assert.deepEqual(await t.git.switch(r.dir, 'next'), {});
      assert.equal(readFileSync(path.join(r.dir, 'a.txt'), 'utf8'), 'next\n');
      assert.equal(readFileSync(path.join(other, 'a.txt'), 'utf8'), 'outside-line\n');
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  // Дочерний `git status` подмодуля берёт `core.worktree` из его конфига: перекрыть это нечем, поэтому отказ.
  it('status отказывает, если core.worktree подмодуля уводит его в другое дерево', async () => {
    using inner = filterRepo();
    using outer = repo({ files: { 'a.txt': 'a\n' } });
    await using t = await rig({ repos: [outer.dir] });
    const { marker, script } = driver(t.box.root);
    const other = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-git-other-')));
    try {
      sh(outer.dir, 'submodule', 'add', '-q', inner.dir, 'sub');
      sh(outer.dir, 'commit', '-q', '-m', 'sub');
      const nested = path.join(other, 'deep');
      makeRepo(nested);
      sh(nested, 'config', 'filter.x.clean', script);
      touchOld(path.join(nested, 'f.txt'));
      const sub = path.join(outer.dir, 'sub');
      sh(sub, 'update-index', '--add', '--cacheinfo', `160000,${sh(nested, 'rev-parse', 'HEAD').trim()},deep`);
      sh(sub, 'config', 'core.worktree', other);

      await assert.rejects(t.git.status(outer.dir), /core\.worktree/);

      assert.equal(existsSync(marker), false, 'драйвер фильтра выполнен');
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  // `status` из подкаталога смотрит на весь репозиторий, и ключи собираются с его корня.
  it('status из подкаталога не запускает фильтр подмодуля вне этого подкаталога', async () => {
    using inner = filterRepo();
    using outer = repo({ files: { 'dir/a.txt': 'a\n' } });
    const dir = path.join(outer.dir, 'dir');
    await using t = await rig({ repos: [outer.dir, dir] });
    const { marker, script } = driver(t.box.root);
    sh(outer.dir, 'submodule', 'add', '-q', inner.dir, 'sub');
    sh(outer.dir, 'commit', '-q', '-m', 'sub');
    sh(path.join(outer.dir, 'sub'), 'config', 'filter.x.clean', script);
    touchOld(path.join(outer.dir, 'sub', 'f.txt'));

    assert.ok(await t.git.status(dir));

    assert.equal(existsSync(marker), false, 'драйвер фильтра выполнен');
  });

  // Проект - подкаталог репозитория: корень с `.git` вне области чтения плагина.
  it('проект-подкаталог: status, root и branch работают; подмодуль вне области чтения - отказ, а не пропуск', async () => {
    using inner = filterRepo();
    using outer = repo({ files: { 'dir/a.txt': 'a\n' } });
    const dir = path.join(outer.dir, 'dir');
    await using t = await rig({ repos: [dir] });
    const { marker, script } = driver(t.box.root);
    outer.write('dir/a.txt', 'x\n');

    assert.deepEqual((await t.git.status(dir))?.changes.map((c) => c.path), ['dir/a.txt']);
    assert.equal(await t.git.root(dir), outer.dir);
    assert.equal(await t.git.branch(dir), 'main');

    sh(outer.dir, 'submodule', 'add', '-q', inner.dir, 'sub');
    sh(outer.dir, 'commit', '-q', '-m', 'sub');
    sh(path.join(outer.dir, 'sub'), 'config', 'filter.x.clean', script);
    touchOld(path.join(outer.dir, 'sub', 'f.txt'));

    await assert.rejects(t.git.status(dir), /вне области чтения/);
    assert.equal(existsSync(marker), false, 'драйвер фильтра выполнен');
  });

  it('проект-подкаталог с подмодулем внутри: его фильтр перекрыт, статус есть', async () => {
    using inner = filterRepo();
    using outer = repo({ files: { 'dir/a.txt': 'a\n' } });
    const dir = path.join(outer.dir, 'dir');
    await using t = await rig({ repos: [dir] });
    const { marker, script } = driver(t.box.root);
    sh(outer.dir, 'submodule', 'add', '-q', inner.dir, 'dir/sub');
    sh(outer.dir, 'commit', '-q', '-m', 'sub');
    sh(path.join(dir, 'sub'), 'config', 'filter.x.clean', script);
    touchOld(path.join(dir, 'sub', 'f.txt'));

    assert.deepEqual((await t.git.status(dir))?.changes, []);
    assert.equal(existsSync(marker), false, 'драйвер фильтра выполнен');
  });

  // Корень, названный git, без видимого `.git` принимается только когда конфиг его не переставлял.
  it('проект-подкаталог: core.worktree на внешний каталог - отказ, в нём ничего не читается и не пишется', async () => {
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-git-outside-')));
    try {
      const top = path.join(outside, 'repo');
      const dir = path.join(top, 'sub');
      mkdirSync(dir, { recursive: true });
      sh(top, 'init', '-q', '-b', 'main');
      writeFileSync(path.join(dir, 'a.txt'), 'a\n');
      sh(top, 'add', '.');
      sh(top, 'commit', '-q', '-m', 'init');
      sh(top, 'switch', '-q', '-c', 'next');
      writeFileSync(path.join(top, 'new.txt'), 'n\n');
      sh(top, 'add', '.');
      sh(top, 'commit', '-q', '-m', 'next');
      sh(top, 'switch', '-q', 'main');
      writeFileSync(path.join(outside, 'secret.txt'), 's\n');
      await using t = await rig({ repos: [dir] });
      sh(top, 'config', 'core.worktree', outside);

      assert.equal(await t.git.root(dir), null);
      await assert.rejects(t.git.status(dir), /core\.worktree/);
      assert.equal(await t.git.files(dir), null);
      assert.match((await t.git.switch(dir, 'next')).error ?? 'смена прошла', /core\.worktree|Ветки next нет/);
      assert.equal(existsSync(path.join(outside, 'new.txt')), false, 'файл записан вне репозитория');
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('подкаталог подмодуля и подкаталог linked worktree: корень виден только git, статус и ветка есть', async () => {
    using inner = repo({ files: { 'd/a.txt': 'a\n' } });
    using outer = repo({ files: { 'd/b.txt': 'b\n' } });
    sh(outer.dir, 'submodule', 'add', '-q', inner.dir, 'libs/lib');
    sh(outer.dir, 'commit', '-q', '-m', 'sub');
    const linked = `${inner.dir}-linked`;
    sh(inner.dir, 'worktree', 'add', '-q', linked, '-b', 'other');
    try {
      const lib = path.join(outer.dir, 'libs', 'lib');
      await using t = await rig({ repos: [path.join(lib, 'd'), path.join(linked, 'd')] });
      writeFileSync(path.join(lib, 'd', 'a.txt'), 'x\n');

      assert.equal(await t.git.root(path.join(lib, 'd')), lib);
      assert.deepEqual((await t.git.status(path.join(lib, 'd')))?.changes.map((c) => c.path), ['d/a.txt']);
      assert.equal(await t.git.root(path.join(linked, 'd')), linked);
      assert.equal((await t.git.status(path.join(linked, 'd')))?.branch, 'other');

      // Ключ подмодуля законен, только пока ведёт в каталог этого подмодуля.
      sh(lib, 'config', 'core.worktree', path.dirname(outer.dir));
      await assert.rejects(t.git.status(path.join(lib, 'd')), /core\.worktree/);
    } finally {
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // Каталог с раскладкой bare-репозитория можно закоммитить, в отличие от `.git`: его конфиг и индекс тогда чужие.
  for (const worktree of ['', '\tworktree = .\n']) {
    it(`подкаталог с раскладкой bare-репозитория${worktree ? ' и core.worktree' : ''} не читается как репозиторий`, async () => {
      using r = repo({ files: { 'a.txt': 'a\n' } });
      const dir = path.join(r.dir, 'layout');
      mkdirSync(path.join(dir, 'objects'), { recursive: true });
      await using t = await rig({ repos: [dir] });
      const { marker, script } = driver(t.box.root);
      mkdirSync(path.join(dir, 'refs'), { recursive: true });
      writeFileSync(path.join(dir, 'HEAD'), 'ref: refs/heads/main\n');
      writeFileSync(path.join(dir, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${worktree}[filter "x"]\n\tclean = ${script}\n`);
      writeFileSync(path.join(dir, '.gitattributes'), 'f.txt filter=x\n');
      writeFileSync(path.join(dir, 'f.txt'), 'a\n');
      execFileSync('git', ['--git-dir=.', '--work-tree=.', '-c', 'filter.x.clean=cat', 'add', 'f.txt', '.gitattributes'], { cwd: dir, env: ENV });
      touchOld(path.join(dir, 'f.txt'));

      assert.equal(await t.git.status(dir).catch(() => null), null);
      await t.git.changes(dir);
      assert.equal(await t.git.root(dir), null);
      assert.equal(existsSync(marker), false, 'драйвер фильтра выполнен');
    });
  }

  it('status вне репозитория отвечает null: пустого статуса, как у ai-cyborg, нет - «не репозиторий» не смешивается с «чисто»', async () => {
    await using t = await rig();
    assert.equal(await t.git.status(t.plain), null);
  });

  it('status перекрывает фильтр с U+2028 в имени подсекции', async () => {
    using r = filterRepo();
    await using t = await rig({ repos: [r.dir] });
    const { marker, script } = driver(t.box.root);
    const name = 'x y';
    r.write('.gitattributes', `f.txt filter=${name}\n`);
    r.git('commit', '-q', '-am', 'attrs');
    r.git('config', `filter.${name}.clean`, script);
    touchOld(path.join(r.dir, 'f.txt'));

    const status = await t.git.status(r.dir);

    assert.equal(existsSync(marker), false, 'драйвер фильтра выполнен');
    assert.deepEqual(status?.changes, []);
  });

  for (const failing of ['--get-regexp', 'ls-files']) {
    it(`при ошибке ${failing} status отказывает (ai-cyborg: пустой статус) и не запускает git status`, async () => {
      using r = filterRepo();
      await using t = await rig({ repos: [r.dir] });
      const { marker, script } = driver(t.box.root);
      r.git('config', 'filter.x.clean', script);
      touchOld(path.join(r.dir, 'f.txt'));
      r.write('new.txt', 'n\n');
      t.failOn(failing);

      await assert.rejects(t.git.status(r.dir), /git (config|ls-files): код 2/);

      assert.equal(existsSync(marker), false, 'драйвер фильтра выполнен');
      assert.deepEqual(t.runs().filter((c) => ` ${c} `.includes(' status ')), [], 'git status запущен без перекрытия');
    });
  }

  // Пустой каталог незаполненного подмодуля - обычный итог clone без --recurse-submodules.
  it('status не вызывает git для незаполненного подмодуля', async () => {
    using r = filterRepo();
    await using t = await rig({ repos: [r.dir] });
    const head = r.git('rev-parse', 'HEAD').trim();
    r.git('update-index', '--add', '--cacheinfo', `160000,${head},sub`);
    r.git('commit', '-q', '-m', 'gitlink');
    const sub = path.join(r.dir, 'sub');
    mkdirSync(sub);

    await t.git.status(r.dir);

    assert.deepEqual(t.calls().filter((c) => c.cwd === sub || c.args.includes(sub)), [], 'вызов git для незаполненного подмодуля');
  });

  it('при имени подсекции не в UTF-8 status отказывает (ai-cyborg: пустой статус) и не запускает фильтр', async () => {
    using r = filterRepo();
    await using t = await rig({ repos: [r.dir] });
    const { marker, script } = driver(t.box.root);
    r.write('.gitattributes', Buffer.concat([Buffer.from('f.txt filter=p'), Buffer.from([0xff]), Buffer.from('q\n')]));
    r.git('commit', '-q', '-am', 'attrs');
    appendFileSync(path.join(r.dir, '.git', 'config'), Buffer.concat([Buffer.from('[filter "p'), Buffer.from([0xff]), Buffer.from(`q"]\n\tclean = ${script}\n`)]));
    touchOld(path.join(r.dir, 'f.txt'));
    r.write('new.txt', 'n\n');

    await assert.rejects(t.git.status(r.dir), /не в UTF-8/);
    assert.equal(existsSync(marker), false, 'драйвер фильтра выполнен');
  });

  // Цепочка заполненных репозиториев: каждый хранит gitlink на вложенный, как заполненный подмодуль.
  function makeChain(root: string, levels: number): string {
    let dir = root;
    makeRepo(dir);
    for (let i = 0; i < levels; i++) {
      const head = sh(dir, 'rev-parse', 'HEAD').trim();
      sh(dir, 'update-index', '--add', '--cacheinfo', `160000,${head},sub`);
      sh(dir, 'commit', '-q', '-m', 'gitlink');
      dir = path.join(dir, 'sub');
      makeRepo(dir);
    }
    return dir;
  }

  it('status перекрывает фильтр репозитория на глубине 3', async () => {
    const base = mkdtempSync(path.join(tmpdir(), 'cyborg-git-chain-'));
    try {
      const top = path.join(realpathSync(base), 'repo');
      const { marker, script } = driver(realpathSync(base));
      const deepest = makeChain(top, 3);
      await using t = await rig({ repos: [top] });
      sh(deepest, 'config', 'filter.x.clean', script);
      touchOld(path.join(deepest, 'f.txt'));

      await t.git.status(top);

      assert.equal(existsSync(marker), false, 'драйвер фильтра выполнен');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('при вложенности глубже предела status отказывает (ai-cyborg: пустой статус)', { timeout: 60_000 }, async () => {
    const base = mkdtempSync(path.join(tmpdir(), 'cyborg-git-chain-'));
    try {
      const top = path.join(realpathSync(base), 'repo');
      makeChain(top, 12);
      writeFileSync(path.join(top, 'new.txt'), 'n\n');
      await using t = await rig({ repos: [top] });

      await assert.rejects(t.git.status(top), /вложенность репозиториев глубже предела/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  // Gitlink заводится через index-info: путь с байтом 0xff в аргумент командной строки строкой не передать.
  function addGitlink(top: string, inner: string, relPath: Buffer): void {
    const sha = sh(inner, 'rev-parse', 'HEAD').trim();
    execFileSync('git', ['-C', top, 'update-index', '--add', '-z', '--index-info'], { input: Buffer.concat([Buffer.from(`160000 ${sha}\t`), relPath, Buffer.from('\0')]), env: ENV });
  }

  function repoWithPopulatedSub(base: string, relPath: Buffer, script: string): string {
    const inner = path.join(base, 'inner');
    makeRepo(inner);
    sh(inner, 'config', 'filter.x.clean', script);
    touchOld(path.join(inner, 'f.txt'));
    const top = path.join(base, 'repo');
    mkdirSync(top);
    sh(top, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(top, 'a.txt'), 'a\n');
    addGitlink(top, inner, relPath);
    renameSync(Buffer.from(inner), Buffer.concat([Buffer.from(`${top}/`), relPath]));
    return top;
  }

  it('status перекрывает фильтр заполненного подмодуля с именем на две точки', async () => {
    const base = mkdtempSync(path.join(tmpdir(), 'cyborg-git-dots-'));
    try {
      const { marker, script } = driver(realpathSync(base));
      const top = repoWithPopulatedSub(realpathSync(base), Buffer.from('..x'), script);
      await using t = await rig({ repos: [top] });

      await t.git.status(top);

      assert.equal(existsSync(marker), false, 'драйвер фильтра подмодуля ..x выполнен');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  // APFS (macOS) отвергает имена не в UTF-8 с EILSEQ: фикстуру там не построить, а проверяемое поведение git от ФС не зависит.
  const acceptsNonUtf8Names = (): boolean => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cyborg-utf8-'));
    try {
      writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0x70, 0xff, 0x71])]), '');
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EILSEQ') return false;
      throw e;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('status с подмодулем по пути не в UTF-8 не запускает его фильтр (отказывает: ai-cyborg отвечал пустым статусом)', { skip: acceptsNonUtf8Names() ? false : 'файловая система не допускает имена файлов не в UTF-8 (EILSEQ)' }, async () => {
    const base = mkdtempSync(path.join(tmpdir(), 'cyborg-git-utf8-'));
    try {
      const { marker, script } = driver(realpathSync(base));
      const top = repoWithPopulatedSub(realpathSync(base), Buffer.from([0x70, 0xff, 0x71]), script);
      await using t = await rig({ repos: [top] });

      await assert.rejects(t.git.status(top), /путь вложенного репозитория не в UTF-8/);

      assert.equal(existsSync(marker), false, 'драйвер фильтра подмодуля выполнен');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  // Платформенно независимая проверка того же утверждения: ФС с именами не в UTF-8 есть не везде (APFS отвергает их), а отказ - в разборе вывода `ls-files`.
  it('gitlink с путём не в UTF-8 (U+FFFD в выводе ls-files) - отказ, а не пропуск: пропущенный подмодуль запустил бы свой фильтр', async () => {
    const out = (stdout: string) => ({ code: 0, signal: null, stdout, stderr: '', truncated: false });
    const host: FilterHost = {
      git: async (args) => (args.includes('config') ? { ...out(''), code: 1 } : out(`160000 ${'a'.repeat(40)} 0\tp\uFFFDq\0`)),
      populated: async () => false,
      workTree: async () => undefined,
      ownTree: async () => true,
    };
    await assert.rejects(filterOverrides(host, '/repo'), /путь вложенного репозитория не в UTF-8/);
    const clean: FilterHost = { ...host, git: async (args) => (args.includes('config') ? { ...out(''), code: 1 } : out(`160000 ${'a'.repeat(40)} 0\tsub\0`)) };
    assert.deepEqual(await filterOverrides(clean, '/repo'), { GIT_CONFIG_COUNT: '0' }, 'незаполненный подмодуль с нормальным именем пропускается');
  });

  it('status не перекрывает фильтр из глобального конфига: он доверенный', async () => {
    using r = filterRepo();
    await using t = await rig({ repos: [r.dir] });
    const { marker, script } = driver(t.box.root);
    // HOME плагина - каталог набора: его `.gitconfig` и есть глобальный конфиг пользователя.
    writeFileSync(path.join(t.box.root, '.gitconfig'), `[filter "x"]\n\tclean = ${script}\n`);
    touchOld(path.join(r.dir, 'f.txt'));

    await t.git.status(r.dir);

    assert.equal(existsSync(marker), true, 'доверенный глобальный фильтр перекрыт');
  });

  it('status перекрывает фильтр из worktree-конфига', async () => {
    using r = filterRepo();
    await using t = await rig({ repos: [r.dir] });
    const { marker, script } = driver(t.box.root);
    r.git('config', 'extensions.worktreeConfig', 'true');
    r.git('config', '--worktree', 'filter.x.clean', script);
    touchOld(path.join(r.dir, 'f.txt'));

    await t.git.status(r.dir);

    assert.equal(existsSync(marker), false, 'драйвер фильтра из worktree-конфига выполнен');
  });

  it('перекрытие не мешает видеть изменения: `required = true` у фильтра, который не запустили, не роняет status, а правка файла видна', async () => {
    using r = filterRepo();
    await using t = await rig({ repos: [r.dir] });
    const { marker, script } = driver(t.box.root);
    r.git('config', 'filter.x.clean', script);
    r.git('config', 'filter.x.required', 'true');
    r.write('f.txt', 'b\n');
    const status = await t.git.status(r.dir);
    assert.deepEqual(status?.changes.map((c) => `${c.index}${c.worktree} ${c.path}`), [' M f.txt']);
    assert.equal(existsSync(marker), false);
    const runs = t.runs();
    assert.equal(runs.length, 3, 'config, ls-files, status');
    assert.ok(runs.slice(0, 2).some((c) => c.includes('config --show-scope --null --name-only --get-regexp')));
    assert.ok(runs.slice(0, 2).some((c) => c.endsWith('ls-files --stage -z --full-name -- :/')));
    assert.ok(runs[2]?.endsWith(' status --porcelain=v1 -z --branch --untracked-files=all'));
  });
});
