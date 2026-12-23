// Перенос блоков CommandStore и PromptStore из commands-store.test.ts и prompts.test.ts ai-cyborg: общий файл кнопок и файл промптов - в каталоге данных плагина.
// Блоки ProjectStore про раздел `commands` файла проекта - в `project.test.ts` (поверх настоящего `projects`).

import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { OsFs } from '@cyborg-harness/contracts';
import { CommandStore, PromptStore } from '../stores.ts';

/** Файлы настоящие; отказ «нет файла» - с кодом ядра. */
const disk = {
  readText: (file: string) =>
    readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      throw Object.assign(new Error(error.message), { code: error.code === 'ENOENT' ? 'NotFound' : error.code });
    }),
  writeText: (file: string, text: string) => writeFile(file, text),
  mkdir: async () => undefined,
} as unknown as OsFs;

const dir = async () => {
  const made = await mkdtemp(path.join(tmpdir(), 'buttons-store-'));
  return { path: made, file: path.join(made, 'file.json'), [Symbol.asyncDispose]: () => rm(made, { recursive: true, force: true }) };
};
const canChmod = process.platform !== 'win32' && process.getuid?.() !== 0;

describe('CommandStore: общий файл кнопок', () => {
  it('нет файла - undefined без замечания; записанное читается как есть', async () => {
    await using d = await dir();
    const store = new CommandStore(disk, d.file);
    assert.deepEqual(await store.read(), { raw: undefined });
    await store.saveCommands([{ label: 'a', text: 'b' }]);
    assert.deepEqual(await store.read(), { raw: [{ label: 'a', text: 'b' }] });
  });

  it('файл не JSON: замечание, запись отказана, файл не затёрт', async () => {
    await using d = await dir();
    await writeFile(d.file, '[');
    const store = new CommandStore(disk, d.file);
    assert.match((await store.read()).problem ?? '', /Файл общих кнопок .* не разобран/);
    await assert.rejects(store.saveCommands([]), /не разобран.*кнопки записаны не были/);
    assert.equal(await readFile(d.file, 'utf8'), '[');
  });

  it('файл не читается: замечание «не прочитан», запись отказана', { skip: !canChmod }, async () => {
    await using d = await dir();
    await writeFile(d.file, '[]');
    await chmod(d.file, 0o000);
    try {
      const store = new CommandStore(disk, d.file);
      assert.match((await store.read()).problem ?? '', /не прочитан/);
      await assert.rejects(store.saveCommands([]), /не прочитан/);
    } finally {
      await chmod(d.file, 0o600);
    }
  });
});

describe('PromptStore: файл промптов', () => {
  it('нет файла - undefined без замечаний; записанное читается как есть', async () => {
    await using d = await dir();
    const store = new PromptStore(disk, d.file);
    assert.deepEqual(await store.read(), { raw: undefined });
    assert.equal(await store.load(), undefined);
    await store.savePrompts({ 'mr.ci': { text: 'свой' } });
    assert.deepEqual(JSON.parse(await readFile(d.file, 'utf8')), { 'mr.ci': { text: 'свой' } });
    assert.deepEqual(await store.load(), { 'mr.ci': { text: 'свой' } });
  });

  it('файл не JSON: окну - замечание, старту сессии - ошибка, а не встроенный промпт молча', async () => {
    await using d = await dir();
    await writeFile(d.file, '{');
    const store = new PromptStore(disk, d.file);
    assert.match((await store.read()).problem ?? '', /Файл промптов .* не разобран/);
    await assert.rejects(store.load(), /не разобран.*Кнопки/s);
  });
});
