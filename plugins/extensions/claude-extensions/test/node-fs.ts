// Файлы шлюза поверх `node:fs` для перенесённых модульных тестов: те же коды отказа (`NotFound`), прав тут нет - их проверяют тесты на ядре (plugin.test.ts).

import { mkdir, open, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import type { ReadFs } from '../extensions-read.ts';
import type { UsageFs } from '../extensions-usage.ts';

const coded = (error: unknown): never => {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') throw Object.assign(new Error('нет пути'), { code: 'NotFound' });
  throw error;
};

function utf8End(buffer: Buffer, n: number): number {
  for (let i = n - 1; i >= Math.max(0, n - 4); i--) {
    const byte = buffer[i] ?? 0;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte < 0x80 ? 1 : byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return i + length > n ? i : n;
  }
  return n;
}

export const nodeFs: ReadFs & UsageFs = {
  writeText: (file, text) => writeFile(file, text),
  mkdir: (dir) => mkdir(dir, { recursive: true }).then(() => undefined),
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
      const { size } = await handle.stat();
      // Как шлюз: незаконченный символ UTF-8 на конце куска (не файла) не входит.
      const end = offset + bytesRead >= size ? bytesRead : utf8End(buffer, bytesRead);
      return { text: buffer.subarray(0, end).toString('utf8'), bytes: end, size };
    } finally {
      await handle.close();
    }
  },
};
