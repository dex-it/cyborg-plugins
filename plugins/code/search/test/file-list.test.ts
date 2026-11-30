// Перенос test/file-list.test.ts ai-cyborg: список файлов корня для поиска по имени. `gitFiles` теперь `cyborg.git.files` (его читает `search.load`), `walkFiles` - `walkFiles` плагина поверх `ctx.os.fs`.
// Утверждения те же; добавлено то, чего у ai-cyborg не было: предел списка, который видит окно.

import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { DirEntry } from '@cyborg-harness/contracts';
import { walkFiles } from '../files.ts';
import type { FilesReply, LoadReply } from '../protocol.ts';
import { openSearch, repo, rig } from './kit.ts';

const lister = { list: async (dir: string): Promise<DirEntry[]> => readdirSync(dir, { withFileTypes: true }).map((e) => ({ name: e.name, kind: e.isDirectory() ? 'dir' : 'file' })) };

describe('список файлов для поиска', () => {
  it('git: отслеживаемые и новые без игнорируемых; вне git - обход каталога', async () => {
    using r = repo({ files: { 'sub/a.txt': '', '.gitignore': 'ignored.txt\n' } });
    await using t = await rig({ repos: [r.dir] });
    r.write('new.txt', '');
    r.write('ignored.txt', '');
    const plainDir = path.join(t.plain, 'loose');
    mkdirSync(path.join(plainDir, 'd'), { recursive: true });
    writeFileSync(path.join(plainDir, 'd', 'f.txt'), '');
    const o = await openSearch(t, 'files');
    const ask = async (re: string): Promise<FilesReply> => (await t.kernel.runOwn('search', 'search.files', o.data.ticket, re, { regex: true, caseSensitive: false, wholeWord: false })) as FilesReply;
    assert.equal(((await ask('.')) as FilesReply).loading, true, 'до search.load список не отдаётся');
    const loaded = (await t.kernel.runOwn('search', 'search.load', o.data.ticket)) as LoadReply;
    assert.equal(loaded.truncated, false);
    const reply = await ask('.');
    const mine = reply.hits.filter((h) => h.root === 0).map((h) => h.rel).toSorted();
    assert.deepEqual(mine, ['.gitignore', 'new.txt', 'sub/a.txt']);
    const other = reply.hits.filter((h) => h.root === 1).map((h) => h.rel);
    assert.ok(other.includes('loose/d/f.txt'), other.join(', '));
    assert.equal((await t.stats()).walks, 1, 'обход каталога вне git, git для репозитория');
    t.kernel.closeModal('search', 'search', undefined);
    await o.done;
  });

  it('walkFiles: файлы всех уровней без .git', async () => {
    const { mkdtempSync, realpathSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { rmSync } = await import('node:fs');
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-files-')));
    try {
      mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
      mkdirSync(path.join(dir, '.git'));
      writeFileSync(path.join(dir, '.git', 'HEAD'), '');
      writeFileSync(path.join(dir, 'a', 'b', 'c.txt'), '');
      writeFileSync(path.join(dir, 'top.txt'), '');
      assert.deepEqual((await walkFiles(lister, dir)).toSorted(), ['a/b/c.txt', 'top.txt']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('обход каталога вне git ограничен 50 000 файлов', async () => {
    const calls: string[] = [];
    const fake = {
      list: async (dir: string): Promise<DirEntry[]> => {
        calls.push(dir);
        return [{ name: 'd1', kind: 'dir' as const }, { name: 'd2', kind: 'dir' as const }, ...Array.from({ length: 20_000 }, (_, i) => ({ name: `f${String(i)}`, kind: 'file' as const }))];
      },
    };
    const files = await walkFiles(fake, '/x');
    assert.ok(files.length >= 50_000 && files.length < 80_000, String(files.length));
    assert.equal(calls.length, 3);
  });
});
