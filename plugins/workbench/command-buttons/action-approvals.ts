// Одобренные тексты консольных действий (FR-22015, FR-22017). Перенос src/main/action-approvals.ts ai-cyborg (0406ec7): файл - в каталоге данных
// плагина (другим плагинам он закрыт), свёртка - `crypto.subtle`.

import type { OsFs } from '@cyborg-harness/contracts';

const LIMIT = 1000;
const SHA256 = /^[0-9a-f]{64}$/;

/** Ключ одобрения - sha256 точного текста (без нормализации): файл не хранит ни текста команд, ни значений подстановок. */
export async function digest(template: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(template)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const keysOf = (data: unknown): string[] => {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return [];
  const { version, approved } = data as Record<string, unknown>;
  if (version !== 1 || typeof approved !== 'object' || approved === null || Array.isArray(approved)) return [];
  return Object.keys(approved).filter((key) => SHA256.test(key));
};

/** Порядок ключей файла - очередь вытеснения: повтор одобрения переносит ключ в конец. */
export class ActionApprovals {
  readonly file: string;
  readonly limit: number;
  readonly #fs: Pick<OsFs, 'readText' | 'writeText' | 'mkdir'>;
  /** Записи по одной: два одобрения подряд не затирают друг друга. */
  #chain: Promise<unknown> = Promise.resolve();

  constructor(fs: Pick<OsFs, 'readText' | 'writeText' | 'mkdir'>, file: string, limit = LIMIT) {
    this.#fs = fs;
    this.file = file;
    this.limit = limit;
  }

  /** Файл читается при каждом вызове: переживает перезапуск и видит запись другого экземпляра; нечитаемый файл - пусто. */
  async #read(): Promise<string[]> {
    try {
      return keysOf(JSON.parse(await this.#fs.readText(this.file)));
    } catch {
      return [];
    }
  }

  async has(template: string): Promise<boolean> {
    const key = await digest(template);
    return (await this.#read()).includes(key);
  }

  /** Сбой записи не бросает и не меняет файл: текст останется неодобренным, следующий запуск спросит снова. */
  approve(templates: readonly string[]): Promise<boolean> {
    const job = async (): Promise<boolean> => {
      if (templates.length === 0) return true;
      const added = await Promise.all(templates.map(digest));
      const keys = [...(await this.#read()).filter((key) => !added.includes(key)), ...added];
      const kept = keys.slice(-this.limit);
      try {
        await this.#fs.mkdir(this.file.slice(0, this.file.lastIndexOf('/')));
        await this.#fs.writeText(this.file, `${JSON.stringify({ version: 1, approved: Object.fromEntries(kept.map((key) => [key, 1])) }, null, 2)}\n`);
        return true;
      } catch {
        return false;
      }
    };
    const next = this.#chain.then(job, job);
    this.#chain = next.catch(() => undefined);
    return next;
  }
}
