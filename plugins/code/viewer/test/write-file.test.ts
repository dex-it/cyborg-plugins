// Канал fs:write (`viewer.write`, FR-16004): `write-file.test.ts` ai-cyborg (запись против base, конфликт и force, нет файла, предел 5 МБ) и часть `allowed-paths.test.ts` про `fs:write`
// (только существующий Markdown в физических границах, вне `.git`, форма запроса). Утверждения те же; меняется способ доступа: запись идёт через шлюз ядра (`fs.writeText`),
// а границу областей держит право `fs.write: workspace` без `workspace.git`.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { WriteReply } from '../protocol.ts';
import { MAX_VIEW_BYTES } from '../read.ts';
import { writablePath } from '../write-file.ts';
import { repo, rig, type Rig } from './kit.ts';

const write = (t: Rig, request: unknown): Promise<WriteReply> => t.run('viewer.write', request) as Promise<WriteReply>;
const put = (file: string, text = 'x'): string => (writeFileSync(file, text), file);

describe('viewer.write: запись правки (канал fs:write)', () => {
  it('диск совпадает с base - файл перезаписан', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const file = r.write('a.md', '# было\n');
    assert.deepEqual(await write(t, { file, content: '# стало\n', base: '# было\n', force: false }), { saved: true });
    assert.equal(readFileSync(file, 'utf8'), '# стало\n');
    assert.deepEqual(readdirSync(r.dir).filter((n) => n.endsWith('.tmp')), [], 'временного файла записи не осталось');
    t.clean();
  });

  it('файл изменён на диске после начала правки - конфликт без записи; force перезаписывает', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const file = r.write('a.md', 'сессия дописала\n');
    assert.deepEqual(await write(t, { file, content: 'правка\n', base: 'было\n', force: false }), { conflict: true });
    assert.equal(readFileSync(file, 'utf8'), 'сессия дописала\n');
    assert.deepEqual(await write(t, { file, content: 'правка\n', base: 'было\n', force: true }), { saved: true });
    assert.equal(readFileSync(file, 'utf8'), 'правка\n');
    // force не задан вовсе - как false.
    writeFileSync(file, 'другое\n');
    assert.deepEqual(await write(t, { file, content: 'правка 2\n', base: 'правка\n' }), { conflict: true });
    t.clean();
  });

  it('файла нет - отказ, файл не создан; правка больше предела - отказ, файл цел', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const missing = path.join(r.dir, 'new.md');
    await assert.rejects(write(t, { file: missing, content: 'x', base: 'x', force: true }), /Файл не найден/);
    assert.equal(existsSync(missing), false);
    const file = r.write('a.md', 'x');
    const reply = await write(t, { file, content: 'я'.repeat(3 * 1024 * 1024), base: 'x', force: true });
    assert.match('error' in reply ? reply.error : '', /больше 5 МБ/);
    assert.equal(readFileSync(file, 'utf8'), 'x');
    assert.equal(MAX_VIEW_BYTES, 5 * 1024 * 1024);
  });

  it('режим файла сохраняется (запись через временный файл и переименование)', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const file = r.write('a.md', 'a\n');
    chmodSync(file, 0o640);
    assert.deepEqual(await write(t, { file, content: 'b\n', base: 'a\n' }), { saved: true });
    assert.equal(readFileSync(file, 'utf8'), 'b\n');
    assert.equal(statSync(file).mode & 0o777, 0o640);
    t.clean();
  });

  it('файл только для чтения не перезаписывается: причина в ответе, диск цел', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const file = r.write('ro.md', 'a\n');
    chmodSync(file, 0o444);
    const reply = await write(t, { file, content: 'b\n', base: 'a\n' });
    assert.ok('error' in reply, JSON.stringify(reply));
    assert.equal(readFileSync(file, 'utf8'), 'a\n');
  });
});

describe('viewer.write: границы (часть allowed-paths.test.ts: fs:write)', () => {
  it('только существующий Markdown в физических границах репозитория и вне .git', async () => {
    using r = repo();
    using other = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const doc = r.write('README.md');
    const upper = r.write('Notes.MARKDOWN');
    const code = r.write('a.ts');
    const inGit = put(path.join(r.dir, '.git', 'note.md'));
    const foreign = other.write('secret.md');
    symlinkSync(foreign, path.join(r.dir, 'link.md'));
    symlinkSync(code, path.join(r.dir, 'code.md'));
    const request = (file: string, extra: object = {}): object => ({ file, content: 'new', base: 'x\n', ...extra });
    await assert.rejects(write(t, request(foreign)), /PermissionDenied|вне|доступ/i);
    await assert.rejects(write(t, request(path.join(r.dir, 'link.md'))), /PermissionDenied|вне|доступ/i);
    await assert.rejects(write(t, request(`${r.dir}/../${path.basename(other.dir)}/secret.md`)), /\.\./);
    await assert.rejects(write(t, request(code)), /только Markdown/);
    await assert.rejects(write(t, request(path.join(r.dir, 'code.md'))), /только Markdown/);
    await assert.rejects(write(t, request(inGit)), /\.git/);
    await assert.rejects(write(t, request(path.join(r.dir, 'new.md'))), /Файл не найден/);
    // Не запись вовсе - отказывает ядро по схеме команды (до обработчика), форму записи проверяет плагин.
    for (const bad of [undefined, 42]) await assert.rejects(write(t, bad), /не record|record/);
    for (const bad of [{ file: doc }, { file: doc, content: 1, base: '' }, { file: doc, content: '', base: '', force: 'yes' }]) {
      await assert.rejects(write(t, bad), /Некорректная запись файла/);
    }
    // Отказы ничего не записали: файлы целы, нового нет.
    assert.equal(readFileSync(foreign, 'utf8'), 'x\n');
    assert.equal(readFileSync(code, 'utf8'), 'x\n');
    assert.equal(readFileSync(inGit, 'utf8'), 'x');
    assert.equal(existsSync(path.join(r.dir, 'new.md')), false);
    assert.deepEqual(await write(t, request(doc)), { saved: true });
    assert.deepEqual(await write(t, request(upper, { base: 'нет', force: true })), { saved: true });
    assert.equal(readFileSync(doc, 'utf8'), 'new');
    assert.equal(readFileSync(upper, 'utf8'), 'new');
  });

  it('шлюз закрывает запись в .git и вне workspace сам: плагин без проверок отказа не получил бы (второй рубеж независим от проверок плагина)', async () => {
    using r = repo();
    using other = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const inGit = put(path.join(r.dir, '.git', 'x.md'));
    const foreign = other.write('x.md');
    // Плагин-сосед с тем же правом `fs.write: workspace` (без `workspace.git`) пишет в обход проверок `viewer`: отказывает ядро.
    const writer = t.reader.ctx().os;
    await assert.rejects(writer.fs.writeText(inGit, 'взлом'), /PermissionDenied|denied|вне|доступ|не разрешен/i);
    await assert.rejects(writer.fs.writeText(foreign, 'взлом'), /PermissionDenied|denied|вне|доступ|не разрешен/i);
    assert.equal(readFileSync(inGit, 'utf8'), 'x');
    assert.equal(readFileSync(foreign, 'utf8'), 'x\n');
  });

  it('проверка пути плагина по физическому пути: ссылка на не-Markdown и .git в любом сегменте', async () => {
    const real = { kind: 'file' as const, size: 1, mtimeMs: 0 };
    const gate = (map: Record<string, string>) => ({ realpath: async (p: string) => map[p] ?? p, stat: async () => real });
    await assert.rejects(writablePath(gate({ '/r/a.md': '/r/a.ts' }), '/r/a.md'), /только Markdown/);
    await assert.rejects(writablePath(gate({ '/r/a.md': '/r/.git/hooks/a.md' }), '/r/a.md'), /\.git/);
    await assert.rejects(writablePath(gate({}), '/r/.git/a.md'), /\.git/);
    await assert.rejects(writablePath({ realpath: async (p) => p, stat: async () => ({ ...real, kind: 'dir' as const }) }, '/r/dir.md'), /не файл/);
    assert.equal(await writablePath(gate({ '/t/r/a.md': '/private/t/r/a.md' }), '/t/r/a.md'), '/private/t/r/a.md');
  });

  it('команды записи и счётчика закрыты другим плагинам: вызывает человек из вида', async () => {
    using r = repo();
    await using t = await rig();
    await t.setProject([r.dir]);
    const file = r.write('a.md', 'a');
    await assert.rejects(t.reader.ctx().commands.run('viewer.write', { file, content: 'b', base: 'a' }));
    await assert.rejects(t.reader.ctx().commands.run('viewer.unsaved', 3));
    await assert.rejects(t.reader.ctx().commands.run('viewer.image', '/a.png', 'x'));
    assert.equal(readFileSync(file, 'utf8'), 'a');
    mkdirSync(path.join(r.dir, 'd'));
  });
});
