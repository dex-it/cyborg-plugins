// Конфиг репозитория на хосте недоверенный: ни чтение, ни поиск, ни смена ветки не запускают команду из него.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { gitHeadContent, gitStatus, gitSwitch } from '../src/main/git';
import { gitDiffSearch, gitGrep } from '../src/main/git-search';

const ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const sh = (cwd: string, ...args: string[]): string => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });

/** События хуков, до которых дотягиваются команды демона. Хуки из конфига есть с git 2.54, старшие версии эти ключи не читают. */
const EVENTS = ['post-checkout', 'post-index-change', 'reference-transaction', 'pre-auto-gc', 'post-merge', 'post-rewrite'];
const BASE = 'needle\ntwo\nthree\nfour\nfive\n';

const request = (root: string) => ({ root, query: 'needle', options: { regex: false, caseSensitive: false, wholeWord: false } });

function temp(t: { after: (fn: () => void) => void }): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cyborg-gc-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seed(base: string): string {
  const origin = path.join(base, 'origin');
  sh(base, 'init', '-q', '-b', 'main', 'origin');
  fs.writeFileSync(path.join(origin, 'a.txt'), BASE);
  sh(origin, 'add', '.');
  sh(origin, 'commit', '-qm', 'init');
  sh(origin, 'branch', 'feature');
  return origin;
}

describe('git на хосте: команды из конфига репозитория', () => {
  it('хуки из конфига не запускаются, чтение, поиск и смена ветки работают', async (t) => {
    const base = temp(t);
    const repo = seed(base);
    const marker = path.join(base, 'hook-ran');
    for (const event of EVENTS) {
      // Имя с точкой: перекрытие должно выключить хук и с ним.
      sh(repo, 'config', `hook.x.${event}.command`, `echo ${event} >> '${marker}' #`);
      sh(repo, 'config', `hook.x.${event}.event`, event);
    }
    // Свежие stat-данные при прежнем содержимом: status переписывает индекс.
    fs.utimesSync(path.join(repo, 'a.txt'), new Date(1000), new Date(1000));
    assert.deepEqual(await gitStatus(repo), {});
    fs.writeFileSync(path.join(repo, 'a.txt'), `${BASE}ещё needle\n`);
    assert.deepEqual(await gitStatus(repo), { 'a.txt': 'M' });
    assert.equal(await gitHeadContent(path.join(repo, 'a.txt')), BASE);
    assert.equal((await gitGrep(request(repo), new AbortController().signal)).hits.length, 2);
    assert.equal((await gitDiffSearch(request(repo), new AbortController().signal)).hits.length, 1);
    await gitSwitch(repo, 'feature');
    assert.equal(sh(repo, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'feature');
    assert.equal(fs.existsSync(marker), false, fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '');
  });

  // Git исполняет и хук без имени (`[hook]`, `[hook ""]`), и драйвер фильтра с пустым именем.
  for (const section of ['[hook]', '[hook ""]']) {
    it(`хук ${section} не запускается`, async (t) => {
      const base = temp(t);
      const repo = seed(base);
      const marker = path.join(base, 'hook-ran');
      fs.appendFileSync(path.join(repo, '.git', 'config'), `${section}\n\tcommand = echo ran >> '${marker}' #\n\tevent = post-index-change\n\tevent = post-checkout\n`);
      fs.utimesSync(path.join(repo, 'a.txt'), new Date(1000), new Date(1000));
      assert.deepEqual(await gitStatus(repo), {});
      await gitSwitch(repo, 'feature');
      assert.equal(fs.existsSync(marker), false, 'хук из конфига репозитория запускался');
    });
  }

  it('фильтр с пустым именем не запускается', async (t) => {
    const base = temp(t);
    const repo = seed(base);
    const marker = path.join(base, 'filter-ran');
    fs.writeFileSync(path.join(repo, '.git', 'info', 'attributes'), '* filter=\n');
    fs.appendFileSync(path.join(repo, '.git', 'config'), `[filter ""]\n\tclean = "echo ran >> '${marker}'; cat"\n`);
    fs.utimesSync(path.join(repo, 'a.txt'), new Date(1000), new Date(1000));
    assert.deepEqual(await gitStatus(repo), {});
    await gitDiffSearch(request(repo), new AbortController().signal);
    assert.equal(fs.existsSync(marker), false, 'фильтр из конфига репозитория запускался');
  });

  for (const lazy of ['promisor', 'только фильтр'] as const) {
    it(`partial clone (${lazy}): докачка транспортом из конфига не запускается`, async (t) => {
      const base = temp(t);
      const origin = seed(base);
      sh(origin, 'config', 'uploadpack.allowFilter', 'true');
      const repo = path.join(base, 'work');
      const marker = path.join(base, 'transport-ran');
      sh(base, 'clone', '-q', '--filter=blob:none', '--no-checkout', `file://${origin}`, repo);
      sh(repo, 'read-tree', 'HEAD');
      const transport = path.join(base, 'transport.sh');
      fs.writeFileSync(transport, `#!/bin/sh\n: > '${marker}'\nexit 1\n`, { mode: 0o755 });
      sh(repo, 'config', 'remote.origin.uploadpack', transport);
      // Конфиг репозитория не открывает транспорт заново.
      sh(repo, 'config', 'protocol.file.allow', 'always');
      if (lazy === 'только фильтр') sh(repo, 'config', '--unset', 'remote.origin.promisor');
      fs.writeFileSync(path.join(repo, 'a.txt'), 'needle изменён\n');

      assert.equal(await gitHeadContent(path.join(repo, 'a.txt')), null);
      await gitStatus(repo);
      await gitGrep(request(repo), new AbortController().signal);
      await gitDiffSearch(request(repo), new AbortController().signal);

      // Переименование с правкой: прежнего содержимого в клоне нет, отметки всё равно есть.
      fs.writeFileSync(path.join(repo, 'b.txt'), BASE.replace('five', 'FIVE'));
      sh(repo, 'update-index', '--add', 'b.txt');
      sh(repo, 'update-index', '--force-remove', 'a.txt');
      fs.rmSync(path.join(repo, 'a.txt'));
      assert.deepEqual(await gitStatus(repo), { 'a.txt': 'D', 'b.txt': 'A' });
      assert.equal(fs.existsSync(marker), false, 'команда из конфига репозитория запускалась');
    });
  }
});
