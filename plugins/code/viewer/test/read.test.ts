// Канал fs:read (`viewer.read`): утверждения `readTextFile` ai-cyborg - текст файла, предел 5 МБ, двоичный (NUL в начале), ошибка чтения - плюс то, что добавляет ядро:
// файл читается кусками шлюза (1 МиБ), граница куска не рвёт символ, чтение вне workspace закрыто шлюзом.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MAX_VIEW_BYTES } from '../read.ts';
import type { ReadReply } from '../protocol.ts';
import { repo, rig } from './kit.ts';

describe('viewer.read: чтение с пределами (канал fs:read)', () => {
  it('связанное worktree вне репозиториев проекта читается (workspace.worktrees), записи в нём нет', async () => {
    using r = repo({ files: { 'a.md': '# a\n' } });
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'cyborg-wt-')));
    try {
      const wt = path.join(base, 'wt');
      r.git('worktree', 'add', '-q', '-b', 'wt', wt);
      writeFileSync(path.join(base, 'foreign.md'), 'f');
      await using t = await rig();
      await t.setProject([r.dir]);
      const file = path.join(wt, 'a.md');
      assert.deepEqual(await t.run('viewer.read', file), { content: '# a\n' });
      assert.match(((await t.run('viewer.write', { file, content: 'b', base: '# a\n' })) as { error?: string }).error ?? '', /fs\.write/);
      assert.deepEqual(await t.run('viewer.read', file), { content: '# a\n' }, 'файл не изменён');
      assert.match(((await t.run('viewer.read', path.join(base, 'foreign.md'))) as ReadReply).error ?? '', /./, 'соседний с worktree файл закрыт');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('обычный файл: содержимое как есть, в том числе пустой и без перевода строки', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    assert.deepEqual(await t.run('viewer.read', r.write('a.txt', 'строка 1\nстрока 2\n')), { content: 'строка 1\nстрока 2\n' });
    assert.deepEqual(await t.run('viewer.read', r.write('empty.txt', '')), { content: '' });
    assert.deepEqual(await t.run('viewer.read', r.write('tail.txt', 'без конца')), { content: 'без конца' });
    t.clean();
  });

  it('файл длиннее куска шлюза читается целиком, многобайтовый символ на границе куска не портится', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    // 600 000 символов «я» по 2 байта: граница куска в 1 МиБ приходится на середину символа не на каждой длине, поэтому берём нечётный сдвиг ASCII.
    const text = `a${'я'.repeat(600_000)}\nконец`;
    const reply = (await t.run('viewer.read', r.write('long.txt', text))) as ReadReply;
    assert.equal(reply.error, undefined);
    assert.equal(reply.content, text);
    t.clean();
  });

  it('предел 5 МБ: ровно предел читается, на байт больше - «Файл больше 5 МБ»', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const edge = (await t.run('viewer.read', r.write('edge.txt', 'x'.repeat(MAX_VIEW_BYTES)))) as ReadReply;
    assert.equal(edge.content?.length, MAX_VIEW_BYTES);
    assert.deepEqual(await t.run('viewer.read', r.write('big.txt', 'x'.repeat(MAX_VIEW_BYTES + 1))), { error: 'Файл больше 5 МБ' });
    t.clean();
  });

  it('двоичный файл (NUL в первых 8000) - «Двоичный файл»; NUL дальше начала не считается', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    assert.deepEqual(await t.run('viewer.read', r.write('bin.dat', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2, 3]))), { error: 'Двоичный файл' });
    const late = `${'a'.repeat(9000)}\0хвост`;
    assert.equal(((await t.run('viewer.read', r.write('late.txt', late))) as ReadReply).content, late);
    t.clean();
  });

  it('не файл и нет файла: причина строкой, вызов не падает', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    mkdirSync(path.join(r.dir, 'dir'));
    assert.deepEqual(await t.run('viewer.read', path.join(r.dir, 'dir')), { error: 'Это не файл' });
    const missing = (await t.run('viewer.read', path.join(r.dir, 'нет.txt'))) as ReadReply;
    assert.equal(missing.content, undefined);
    assert.ok(typeof missing.error === 'string' && missing.error.length > 0);
  });

  it('вне workspace шлюз отказывает: ни файл рядом, ни ссылка наружу не читаются', async () => {
    using r = repo();
    using other = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const secret = other.write('secret.txt', 'тайна');
    symlinkSync(secret, path.join(r.dir, 'link.txt'));
    for (const file of [secret, path.join(r.dir, 'link.txt')]) {
      const reply = (await t.run('viewer.read', file)) as ReadReply;
      assert.equal(reply.content, undefined, file);
      assert.ok(reply.error !== undefined, file);
    }
  });

  it('путь без абсолютности, с «..» и NUL отклоняется до шлюза', async () => {
    await using t = await rig();
    for (const bad of ['relative.txt', '/repo/../etc/passwd', '/repo/./x', '/a\0b', '']) await assert.rejects(async () => t.run('viewer.read', bad), /viewer\.read/, bad);
  });
});
