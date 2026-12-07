// Файлы шлюза поверх `node:fs` для перенесённых модульных тестов: те же коды отказа (`NotFound`), прав тут нет - их проверяют тесты на ядре (plugin.test.ts).

import { open, readFile, readdir, realpath, stat } from 'node:fs/promises';
import type { ReadFs } from '../extensions-read.ts';

const coded = (error: unknown): never => {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') throw Object.assign(new Error('нет пути'), { code: 'NotFound' });
  throw error;
};

export const nodeFs: ReadFs = {
  readText: (file) => readFile(file, 'utf8').catch(coded),
  realpath: (file) => realpath(file).catch(coded),
  list: (dir) =>
    readdir(dir, { withFileTypes: true }).then(
      (entries) => entries.map((e) => ({ name: e.name, kind: e.isDirectory() ? ('dir' as const) : e.isSymbolicLink() ? ('link' as const) : ('file' as const) })),
      coded,
    ),
  stat: (file) => stat(file).then((s) => ({ kind: s.isFile() ? ('file' as const) : s.isDirectory() ? ('dir' as const) : ('other' as const), size: s.size, mtimeMs: s.mtimeMs }), coded),
  async readSlice(file, offset, maxBytes) {
    const handle = await open(file, 'r').catch(coded);
    try {
      const buffer = Buffer.alloc(maxBytes);
      const { bytesRead } = await handle.read(buffer, 0, maxBytes, offset);
      return { text: buffer.subarray(0, bytesRead).toString('utf8'), bytes: bytesRead, size: (await handle.stat()).size };
    } finally {
      await handle.close();
    }
  },
};
