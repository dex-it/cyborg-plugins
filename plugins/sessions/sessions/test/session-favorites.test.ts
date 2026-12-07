// Утверждения test/session-favorites.test.ts ai-cyborg: те же данные и проверки; хранилище асинхронное (шлюз `ctx.os.fs`).
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { SessionFavorites } from '../session-favorites.ts';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const fs = { readText: (file: string) => readFile(file, 'utf8'), writeText: (file: string, text: string) => writeFile(file, text) };

async function temp(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cyborg-fav-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'session-favorites.json');
}

test('SessionFavorites: отметка по проекту переживает новый экземпляр, снятие убирает её, чужой номер отклонён', async (t) => {
  const file = await temp(t);
  const store = new SessionFavorites(file, fs);
  assert.deepEqual([...(await store.of('p1'))], []);
  // без ожидания: записи подряд не теряют друг друга
  void store.set('p1', A, true);
  void store.set('p1', B, true);
  void store.set('p1', A, true);
  await store.set('p2', B, true);
  assert.deepEqual([...(await new SessionFavorites(file, fs).of('p1'))].sort(), [A, B]);
  assert.deepEqual([...(await store.of('p2'))], [B]);
  await store.set('p1', A, false);
  assert.deepEqual([...(await store.of('p1'))], [B]);
  await store.set('p2', B, false);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { p1: [B] });
  await assert.rejects(store.set('p1', 'не-номер', true), /Некорректный номер/);
});

test('SessionFavorites: битый файл читается как пустой и перезаписывается', async (t) => {
  const file = await temp(t);
  await writeFile(file, '{не json');
  const store = new SessionFavorites(file, fs);
  assert.equal((await store.of('p1')).size, 0);
  await store.set('p1', A, true);
  assert.deepEqual([...(await store.of('p1'))], [A]);
});
