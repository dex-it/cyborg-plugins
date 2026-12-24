// Файлы плагина в каталоге данных (определения переменных и команды перед запуском): общие для всех окон, 0600 в каталоге 0700, запись атомарная (`writeText` и `mkdir` с `private`, ядро rc.16).
// Ядро старше rc.16 признак молча пропускает, а в файлах лежат значения переменных и команды: поэтому файл по-прежнему заводится и приводится к 0600 программой,
// в аргументах только пути и пустое содержимое нового файла, остальное идёт через `writeText`.
import type { OsFs } from '@cyborg-harness/contracts';
import { MAX_FILE_BYTES } from './env-vars.ts';
import { SHELL, type Run } from './env-eval.ts';

export const FILE_NAME = 'env-vars.json';
export const EMPTY_FILE = '{"version":1,"vars":[]}';

export type Read = { kind: 'absent' } | { kind: 'text'; text: string } | { kind: 'oversize' } | { kind: 'error'; message: string };

export interface EnvStorage {
  read(): Promise<Read>;
  write(text: string): Promise<void>;
  /** Копия повреждённого файла рядом, 0600; ответ - путь копии. */
  keepCorrupt(now: Date): Promise<string>;
}

/** `$2` - содержимое нового файла. */
const PREPARE = 'umask 077; [ -e "$1" ] || printf %s "$2" > "$1"; /bin/chmod 600 "$1"';
const COPY = 'umask 077; /bin/cp "$1" "$2" && /bin/chmod 600 "$2"';

const codeOf = (error: unknown): unknown => (typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined);

export function fileStorage(fs: OsFs, run: Run, dir: string, name = FILE_NAME, empty = EMPTY_FILE): EnvStorage & { readonly file: string } {
  const file = `${dir}/${name}`;
  const shell = async (script: string, ...paths: string[]): Promise<void> => {
    const res = await run(SHELL, ['-c', script, 'managed-env', ...paths], { timeoutMs: 10_000 });
    if (res.code !== 0) throw new Error(`файл ${name} не записан: ${res.stderr.trim() || `код ${String(res.code)}`}`);
  };
  return {
    file,
    async read() {
      try {
        if ((await fs.stat(file)).size > MAX_FILE_BYTES) return { kind: 'oversize' };
        return { kind: 'text', text: await fs.readText(file) };
      } catch (error) {
        return codeOf(error) === 'NotFound' ? { kind: 'absent' } : { kind: 'error', message: error instanceof Error ? error.message : String(error) };
      }
    },
    async write(text) {
      await fs.mkdir(dir, { private: true });
      await shell(PREPARE, file, empty);
      await fs.writeText(file, text, { private: true });
    },
    async keepCorrupt(now) {
      const copy = `${file}.corrupt-${now.toISOString().replace(/[:.]/g, '-')}`;
      await shell(COPY, file, copy);
      return copy;
    },
  };
}
